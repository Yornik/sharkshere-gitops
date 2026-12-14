#!/usr/bin/env node
/* Backup the Foundry data volume from inside the running pod.
 *
 * The CronJob reaches this script through `kubectl exec`: the data
 * volume is RWO iSCSI, and a second pod that mounts it lands on
 * another node and waits on FailedAttachVolume forever. exec reaches
 * the volume through the pod that already holds it. The script runs
 * with the game pod's own user and reads the credentials from the
 * aws-s3.json file the pod already mounts.
 *
 * Standard library only. The S3 calls are presigned URLs (Signature
 * Version 4, query-string form), the same approach as
 * manifests/backup-prune/prune.py. The PUT sets Content-Length from
 * the file size, so it carries a length, not chunked framing.
 * Objects above 4 GiB upload as multipart parts: Hetzner caps a
 * single PUT at 5 GB per object.
 *
 * It deletes, so it is careful about when it does not:
 *   - Only keys matching KEY_RE are considered. Anything else in the
 *     bucket is somebody else's, and is neither counted nor touched.
 *   - The newest MIN_KEEP keys are kept whatever their age.
 *   - Nothing is deleted before this run's own PUT succeeded: a
 *     failed upload exits non-zero with every old key still in place.
 *   - A failed upload leaves the staging tarball on /data; the next
 *     run overwrites it.
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const { execFile } = require("child_process");

const HOST = "nbg1.your-objectstorage.com";
const REGION = "nbg1";
const BUCKET = "yornik-foundry-backups";
const KEY_RE = /^foundry-\d{4}-\d{2}-\d{2}\.tgz$/;
const KEEP_DAYS = 14;
const MIN_KEEP = 7;
const STAGING = "/data/foundry-backup.tgz";
const CREDS = "/data/secrets-s3/aws-s3.json";

// Object storage answers one of these to a request that was fine, and
// will be fine again. Anything else is a real answer and fails at
// once. A PUT retry re-sends the same bytes to the same key, which is
// idempotent, so repeating one is safe.
const TRANSIENT = new Set([429, 500, 502, 503, 504]);

// ------------------------------------------------------------------- S3
// The SigV4 query-string presign, ported from prune.py.

function awsEnc(s, slash) {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.~]/.test(c) || (slash && c === "/")) out += c;
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function presign(method, path, query, access, secret, ttl) {
  const iso = new Date().toISOString();
  const stamp = iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const date = stamp.slice(0, 8);
  const scope = `${date}/${REGION}/s3/aws4_request`;
  const q = Object.assign({}, query, {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${access}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(ttl),
    "X-Amz-SignedHeaders": "host",
  });
  const canonicalQuery = Object.keys(q).sort()
    .map((k) => `${awsEnc(k)}=${awsEnc(q[k])}`).join("&");
  const canonical = [method, awsEnc(path, true), canonicalQuery,
    `host:${HOST}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope,
    crypto.createHash("sha256").update(canonical).digest("hex")].join("\n");
  let k = crypto.createHmac("sha256", Buffer.from("AWS4" + secret)).update(date).digest();
  k = crypto.createHmac("sha256", k).update(REGION).digest();
  k = crypto.createHmac("sha256", k).update("s3").digest();
  k = crypto.createHmac("sha256", k).update("aws4_request").digest();
  const signature = crypto.createHmac("sha256", k).update(toSign).digest("hex");
  return `https://${HOST}${awsEnc(path, true)}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

// ------------------------------------------------------- multipart
// Hetzner caps a single PUT at 5 GB per object. A larger object
// needs multipart upload: parts up to 5 GB, up to 10000 parts per
// object. The single-PUT path stays for small backups. This path
// takes over above 4 GiB, with margin under the cap.
// The reason this path exists: see
// docs/incidents/2026-12-14-foundry-backup-oversized-put.md.

// 256 MiB parts: a retry on a home uplink re-sends at most this
// much, and every part gets a fresh presigned URL.
const PART_SIZE = 256 * 1024 * 1024;
const SINGLE_PUT_LIMIT = 4 * 1024 * 1024 * 1024;

function xmlTag(xml, tag) {
  const m = xml.match(new RegExp("<" + tag + ">([^<]*)</" + tag + ">"));
  return m ? m[1] : null;
}

async function multipartUpload(key, file, access, secret) {
  const size = fs.statSync(file).size;
  const partCount = Math.ceil(size / PART_SIZE);
  if (partCount > 10000) throw new Error(`${partCount} parts exceed the 10000 limit`);

  const initUrl = presign("POST", `/${BUCKET}/${key}`, { uploads: "" }, access, secret, 3600);
  const init = await request(initUrl, { method: "POST",
    headers: { "Content-Type": "application/gzip" } });
  const uploadId = xmlTag(init.body, "UploadId");
  if (!uploadId) throw new Error(`initiate returned no UploadId: ${init.body.slice(0, 200)}`);
  console.log(`multipart: ${size} bytes in ${partCount} parts, uploadId ${uploadId.slice(0, 16)}...`);

  const parts = [];
  try {
    for (let n = 1; n <= partCount; n++) {
      const start = (n - 1) * PART_SIZE;
      const end = Math.min(start + PART_SIZE, size) - 1;
      const url = presign("PUT", `/${BUCKET}/${key}`,
        { partNumber: String(n), uploadId }, access, secret, 3600);
      const res = await request(url, {
        method: "PUT",
        file,
        fileRange: { start, end },
        headers: { "Content-Length": String(end - start + 1) },
      });
      const etag = res.headers && res.headers.etag;
      if (!etag) throw new Error(`part ${n} returned no ETag`);
      parts.push({ n, etag: etag.replace(/"/g, "") });
      console.log(`multipart: part ${n}/${partCount} HTTP ${res.status}`);
    }

    const complete = "<CompleteMultipartUpload>" + parts
      .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>"${p.etag}"</ETag></Part>`)
      .join("") + "</CompleteMultipartUpload>";
    const compUrl = presign("POST", `/${BUCKET}/${key}`, { uploadId }, access, secret, 3600);
    try {
      const done = await request(compUrl, { method: "POST", body: complete,
        headers: { "Content-Length": String(Buffer.byteLength(complete)),
                   "Content-Type": "application/xml" } });
      // The success body carries the ETag of the assembled object.
      // Require it: S3 can answer 200 and report an error in the body.
      if (!xmlTag(done.body, "ETag"))
        throw new Error(`complete returned no ETag: ${done.body.slice(0, 300)}`);
      console.log(`multipart: complete, ${parts.length} parts`);
    } catch (err) {
      // A 504 can arrive after S3 finished the assembly. The retry then
      // answers NoSuchUpload although the object exists. The offsite
      // check decides: it runs after this function returns.
      if (!/NoSuchUpload/.test(String(err.message))) throw err;
      console.error(`multipart: complete failed, offsite check decides: ${String(err.message).slice(0, 200)}`);
    }
  } catch (err) {
    // A failed upload leaves orphaned parts in the bucket. Storage
    // bills them until they are aborted, so abort on every failure.
    const abortUrl = presign("DELETE", `/${BUCKET}/${key}`, { uploadId }, access, secret, 300);
    try {
      await request(abortUrl, { method: "DELETE" });
      console.error("multipart: aborted, parts removed");
    } catch (abortErr) {
      console.error(`multipart: ABORT FAILED, billed parts may remain: ${abortErr.message}`);
    }
    throw err;
  }
}

// One HTTPS call, repeating a transient failure. Collects the body when
// asked; PUT streams the file, so the tarball does not need to fit in
// the container's memory limit.
function request(url, opts, attempt) {
  attempt = attempt || 1;
  return new Promise((resolve, reject) => {
    // One outcome per attempt. Node can close an aborted response with
    // no request error, and a promise that never settles lets the
    // process exit 0 with the backup silently skipped. res "close" is
    // the one settlement point: it fires for complete and cut-off
    // responses alike, and res.complete tells them apart.
    let settled = false;
    let rs = null;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (rs) rs.destroy();
      fn(arg);
    };
    const again = (why) => {
      // Every failure path funnels through here, so the retry cap lives
      // here too: a persistent abort or timeout rejects at the cap, it
      // does not loop forever.
      if (settled) return;
      settled = true;
      if (rs) rs.destroy();
      if (attempt >= 4) return reject(new Error(`gave up after ${attempt} attempts: ${why}`));
      console.error(`retry ${attempt}/3 after ${why}`);
      setTimeout(() => request(url, opts, attempt + 1).then(resolve, reject),
        Math.min(2 ** attempt * 1000, 30000));
    };
    const req = https.request(url, { method: opts.method, headers: opts.headers || {} }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("error", (err) => again(err.code || err.message));
      res.on("close", () => {
        if (!res.complete) return again(`incomplete response after ${res.statusCode}`);
        if (res.statusCode >= 200 && res.statusCode < 300)
          return done(resolve, { status: res.statusCode, body, headers: res.headers });
        if (TRANSIENT.has(res.statusCode)) return again(`HTTP ${res.statusCode}`);
        done(reject, new Error(`HTTP ${res.statusCode}: ${body.slice(0, 400)}`));
      });
    });
    req.setTimeout(120000, () => {
      again("socket timeout");
      req.destroy();
    });
    req.on("error", (err) => again(err.code || err.message));
    if (opts.file) {
      rs = fs.createReadStream(opts.file, opts.fileRange || {});
      // A read failure must fail the upload through the catch block, so
      // the multipart abort runs. An unhandled "error" event would end
      // the process with orphaned parts still in the bucket.
      rs.on("error", (err) => {
        done(reject, new Error(`read failed: ${err.code || err.message}`));
        req.destroy(err);
      });
      rs.pipe(req);
    } else if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

function parseList(xml) {
  const objs = [];
  for (const block of xml.split("<Contents>").slice(1)) {
    const key = (block.match(/<Key>([^<]*)<\/Key>/) || [])[1];
    const mod = (block.match(/<LastModified>([^<]*)<\/LastModified>/) || [])[1];
    const size = (block.match(/<Size>([^<]*)<\/Size>/) || [])[1];
    if (key && mod) objs.push({ key, modified: Date.parse(mod), size: Number(size) });
  }
  const token = (xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/) || [])[1];
  return { objs, token };
}

async function listObjects(access, secret, prefix) {
  const out = [];
  let token = null;
  for (;;) {
    const query = { "list-type": "2", "max-keys": "1000", prefix };
    if (token) query["continuation-token"] = token;
    const url = presign("GET", "/" + BUCKET, query, access, secret, 300);
    const { body } = await request(url, { method: "GET" });
    const page = parseList(body);
    out.push(...page.objs);
    if (!page.token) return out;
    token = page.token;
  }
}

// ----------------------------------------------------------------- main

function runTar() {
  // The volume is live while tar reads it, and GNU tar exits 1 when a
  // file changed or vanished during the read. The copy is
  // crash-consistent by design: LevelDB replays its write-ahead log on
  // the restore. So: retry once for a clean copy, then accept the
  // race. Every other tar error fails the job with its stderr printed
  // - execFile puts that in err.stderr, which console.error(err) alone
  // does not show. Measured 2026-11-30: the first attempt of both
  // backup jobs to date hit the race while a session wrote the volume.
  const args = ["czf", STAGING, "-C", "/data",
    "--exclude=./container_cache", "--exclude=./Logs", "--exclude=./.local",
    "--exclude=./secrets-s3", "--exclude=./foundry-backup.tgz", "."];
  return new Promise((resolve, reject) => {
    const attempt = (n) => execFile("tar", args, (err, _out, stderr) => {
      if (!err) return resolve();
      console.error(`tar attempt ${n}: exit ${err.code}, stderr: ${(stderr || "").trim()}`);
      const race = err.code === 1 && /file (changed|removed) as we read it/i.test(stderr || "");
      if (race && n === 1) {
        fs.rmSync(STAGING, { force: true });
        return attempt(2);
      }
      if (race) {
        console.error("tar: file changed during the read; uploading the crash-consistent copy");
        return resolve();
      }
      reject(new Error(`tar exit ${err.code}: ${(stderr || "").trim()}`));
    });
    attempt(1);
  });
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(CREDS, "utf8"));
  const access = cfg.credentials.accessKeyId;
  const secret = cfg.credentials.secretAccessKey;

  await runTar();
  const size = fs.statSync(STAGING).size;

  const key = `foundry-${new Date().toISOString().slice(0, 10)}.tgz`;
  if (size > SINGLE_PUT_LIMIT) {
    await multipartUpload(key, STAGING, access, secret);
    console.log(`put ${key} ${size} bytes, multipart`);
  } else {
    const url = presign("PUT", `/${BUCKET}/${key}`, null, access, secret, 3600);
    const { status } = await request(url, {
      method: "PUT",
      file: STAGING,
      headers: { "Content-Length": String(size), "Content-Type": "application/gzip" },
    });
    console.log(`put ${key} ${size} bytes, HTTP ${status}`);
  }

  const objects = (await listObjects(access, secret, "foundry-"))
    .filter((o) => KEY_RE.test(o.key))
    .sort((a, b) => b.modified - a.modified);
  // Offsite check: the fresh object must be the newest matching key
  // and carry the uploaded size. A rerun on the same day must not
  // pass against the earlier object, and a silent upload failure
  // must not report a fine run.
  if (!objects.length || objects[0].key !== key || objects[0].size !== size) {
    throw new Error("offsite check failed: newest is " +
      (objects.length ? objects[0].key + " " + objects[0].size + " bytes" : "none") +
      ", expected " + key + " " + size + " bytes");
  }
  fs.unlinkSync(STAGING);
  const doomed = objects.slice(MIN_KEEP)
    .filter((o) => (Date.now() - o.modified) / 86400000 > KEEP_DAYS);
  for (const o of doomed) {
    const u = presign("DELETE", `/${BUCKET}/${o.key}`, null, access, secret, 300);
    const res = await request(u, { method: "DELETE" });
    console.log(`deleted ${o.key}, HTTP ${res.status}`);
  }
  console.log(`kept ${objects.length - doomed.length} of ${objects.length} matching keys`);
}

main().catch((err) => { console.error(err); process.exit(1); });
