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

// One HTTPS call, repeating a transient failure. Collects the body when
// asked; PUT streams the file, so the tarball does not need to fit in
// the container's memory limit.
function request(url, opts, attempt) {
  attempt = attempt || 1;
  return new Promise((resolve, reject) => {
    const again = (why) => {
      console.error(`retry ${attempt}/3 after ${why}`);
      setTimeout(() => request(url, opts, attempt + 1).then(resolve, reject),
        Math.min(2 ** attempt * 1000, 30000));
    };
    const req = https.request(url, { method: opts.method, headers: opts.headers || {} }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ status: res.statusCode, body });
        if (TRANSIENT.has(res.statusCode) && attempt < 4) return again(`HTTP ${res.statusCode}`);
        return reject(new Error(`HTTP ${res.statusCode}`));
      });
    });
    req.setTimeout(120000, () => req.destroy(new Error("socket timeout")));
    req.on("error", (err) => {
      if (attempt < 4) return again(err.code || err.message);
      reject(err);
    });
    if (opts.file) fs.createReadStream(opts.file).pipe(req);
    else req.end();
  });
}

function parseList(xml) {
  const objs = [];
  for (const block of xml.split("<Contents>").slice(1)) {
    const key = (block.match(/<Key>([^<]*)<\/Key>/) || [])[1];
    const mod = (block.match(/<LastModified>([^<]*)<\/LastModified>/) || [])[1];
    if (key && mod) objs.push({ key, modified: Date.parse(mod) });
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
  const url = presign("PUT", `/${BUCKET}/${key}`, null, access, secret, 3600);
  const { status } = await request(url, {
    method: "PUT",
    file: STAGING,
    headers: { "Content-Length": String(size), "Content-Type": "application/gzip" },
  });
  console.log(`put ${key} ${size} bytes, HTTP ${status}`);
  fs.unlinkSync(STAGING);

  const objects = (await listObjects(access, secret, "foundry-"))
    .filter((o) => KEY_RE.test(o.key))
    .sort((a, b) => b.modified - a.modified);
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
