# Foundry VTT on cavecafe.party: deploy, operate, restore runbook

Foundry VTT serves the virtual tabletop at `https://cavecafe.party`. The
pod runs the felddy community image. It installs the licensed
distribution with the foundryvtt.com account and caches the zip on the
data volume. Worlds live in LevelDB on the `foundry-data` volume.
Assets serve from the Hetzner bucket `yornik-foundry-assets`. A nightly
CronJob exec's a backup script inside the pod, which tars the data
volume into `yornik-foundry-backups`.

The failure mode decides the path. Find yours in the decision table,
then follow that section.

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| First deploy: the pod starts slowly or restarts | First boot | [A](#a-first-boot) |
| The name does not resolve, or the browser rejects the certificate | DNS and TLS | [B](#b-dns-and-tls) |
| 1 player cannot join, or every player behind 1 address cannot | Auth and bans | [C](#c-auth-and-bans) |
| The S3 file browser in Foundry lists no bucket | Asset bucket | [D](#d-asset-bucket) |
| A world is lost or broken | Restore | [E](#e-restore) |
| A newer Foundry build is out | Updates | [F](#f-updates) |
| Voice or video does not connect for 1 player | Audio and video | [G](#g-audio-and-video) |

## A. First boot

The first start downloads the distribution zip, about 400 MB, before
the server listens. The startup probe budgets 10 minutes for it. A
later start installs from the cached zip on the volume and takes
seconds.

1. Watch the rollout:

```console
kubectl --context yornik-sharkshere -n foundry rollout status deploy/foundry
```

2. Read the install log while the pod starts:

```console
kubectl --context yornik-sharkshere -n foundry logs -f deploy/foundry
```

3. Read the admin key:

```console
sops -d manifests/foundry/secret-foundry-credentials.enc.yaml
```

4. Open the site. The Setup screen asks for the admin key.

NOTE: The image regenerates the server configuration from the env at
every start. Configuration made in the Setup UI does not survive a
restart. World data on the volume persists unchanged. Change server
configuration in `deployment.yaml`, not in the UI.

## B. DNS and TLS

- The apex records come from the dummy Service `dns-cavecafe-party` in
  `manifests/external-dns/dns-records.yaml`. The external-dns Deployment
  lists the zone in its `--domain-filter` set. Check both when the name
  does not resolve:

```console
dig +short A cavecafe.party
```

- TLS: `cert-manager` issues `Certificate/foundry-tls` via Cloudflare DNS-01 and retries automatically. Check `kubectl --context yornik-sharkshere -n foundry describe certificate foundry-tls` if HTTPS fails.
- DNSSEC: the DS record went live at the `.party` registry on
  2026-11-29, verified against `ns1.dns.nic.party`: the SHA-256 of the
  zone KSK matches the DS. A public resolver can lag the registry by
  hours. When `dig +short DS cavecafe.party` answers empty, query the
  TLD nameserver before you act:

```console
dig +short DS cavecafe.party @ns1.dns.nic.party
```
- CAA: a fresh Cloudflare zone ships Universal SSL. It synthesizes a
  wide CAA set that the API does not list, and the caa-updater job
  stays red while resolvers serve it. Switch Universal SSL off in the
  Cloudflare dashboard. The next Sunday 06:13 UTC run then publishes
  the Let's Encrypt-only set.
- Email Routing stays off in the dashboard. Enabling it rewrites the
  apex SPF and undoes the reject-all job of Sunday 05:53 UTC.

## C. Auth and bans

- The join screen takes the world password. Set 1 per world inside
  Foundry. The admin key of the Setup screen is the generated value in
  the credentials secret.
- Foundry does not rate-limit its own logins. The proxy is the gate:
  fail2ban counts 401 and 403 on `/join` only. 30 refusals in 10
  minutes from 1 address ban it for 1 hour. Ordinary gameplay routes
  carry no ban rule, so a session does not trip it.
- A ban holds every player behind 1 NAT. Lift it by restarting the
  Traefik pods: the counter lives in the Traefik pod memory.
- Rotate the admin key: run `sops` on the credentials file, change
  `foundry_admin_key`, and merge. The next pod start applies it.

## D. Asset bucket

- `aws-s3.json` names the bucket, the Hetzner endpoint and
  `s3ForcePathStyle`. The secret mounts it at `/secrets-s3`, and
  `FOUNDRY_AWS_CONFIG` points at it.
- Foundry serves assets straight from the bucket, so scenes and audio
  cross the Hetzner uplink, not the home uplink.
- The bucket is public-read and carries a CORS policy. The Foundry S3
  article requires both, and the bucket setup applied both.
- When the file browser lists no bucket, the key spelling is the first
  suspect. The Foundry article links the SDK v2 constructor docs, so
  the config ships the v2 name `s3ForcePathStyle`. Rename it to
  `forcePathStyle` (the v3 name), restart, and look again:

```console
sops manifests/foundry/secret-foundry-s3.enc.yaml
```

## E. Restore

CAUTION: Stop the world in Foundry before you untar over it. The tar
overwrites world files under `/data`. A live world can corrupt.

A nightly tarball is crash-consistent, like a power loss: LevelDB
replays its write-ahead log on the first open of a restored world.

1. Decrypt the S3 credentials to a private file:

```console
sops -d manifests/foundry/secret-foundry-s3.enc.yaml > /tmp/fvtt-s3.yaml
chmod 600 /tmp/fvtt-s3.yaml
```

2. Download a tarball with the scratch-venv procedure the estate uses
   for bucket work. The script reads the credentials from the file:

```console
python3 -m venv /tmp/fvtt-venv && /tmp/fvtt-venv/bin/pip install -q boto3
cat > /tmp/fvtt-get.py <<'PY'
import re, sys, boto3, botocore.config
text = open("/tmp/fvtt-s3.yaml").read()
k = re.search(r'S3_ACCESS_KEY_ID:\s*(\S+)', text).group(1)
s = re.search(r'S3_SECRET_ACCESS_KEY:\s*(\S+)', text).group(1)
key = sys.argv[1]
conf = botocore.config.Config(s3={"addressing_style": "path"})
s3 = boto3.client("s3", endpoint_url="https://nbg1.your-objectstorage.com",
                  region_name="nbg1", config=conf,
                  aws_access_key_id=k, aws_secret_access_key=s)
s3.download_file("yornik-foundry-backups", key, "foundry-backup.tgz")
print("downloaded", key)
PY
/tmp/fvtt-venv/bin/python3 /tmp/fvtt-get.py foundry-YYYY-MM-DD.tgz
rm /tmp/fvtt-s3.yaml /tmp/fvtt-get.py
```

3. Find the pod name. `kubectl cp` takes a pod name, not `deploy/name`:

```console
kubectl --context yornik-sharkshere -n foundry get pods -o name
```

4. Copy the tarball into the pod:

```console
kubectl --context yornik-sharkshere -n foundry cp ./foundry-backup.tgz foundry-POD-ID:/data/restore.tgz
```

5. Move the broken world aside. Old LevelDB files must not sit next to
   the restored ones:

```console
kubectl --context yornik-sharkshere -n foundry exec deploy/foundry -- mv /data/Data/worlds/WORLD /data/Data/worlds/WORLD.broken
```

6. Unpack the restore:

```console
kubectl --context yornik-sharkshere -n foundry exec deploy/foundry -- tar xzf /data/restore.tgz -C /data
```

7. Remove the tarball from the volume:

```console
kubectl --context yornik-sharkshere -n foundry exec deploy/foundry -- rm /data/restore.tgz
```

8. Restart the pod:

```console
kubectl --context yornik-sharkshere -n foundry rollout restart deploy/foundry
```

9. Open the world in Foundry.

## F. Updates

Renovate proposes each build bump, and a person merges it. A build can
migrate world data at first start, so read the Foundry release notes
and merge between sessions. The tag in `deployment.yaml` names the
build; the in-app updater stays off in the image.

Rollback: revert the tag. Foundry snapshots world data before a major
migration; the snapshot lands under the world's directory on the
volume.

## G. Audio and video

- Browsers open a microphone or camera on https only. Traefik provides
  the certificate, and `FOUNDRY_PROXY_SSL` makes Foundry speak https
  links. No certificate work exists on the pod.
- Without a relay module, the media flows peer to peer between the
  browsers. The server signals; it carries no voice bytes. A player's
  own upload speed limits the call, not the cluster.
- The estate runs a LiveKit SFU for the Matrix calls. Foundry can use
  the same SFU through the `avclient-livekit` module. The module
  replaces the built-in peer-to-peer client: each player sends their
  audio and video once to the SFU, and a player behind a hard NAT
  connects over ICE-TCP on port 7881. Install the module in each
  Foundry installation with the manifest URL:
  `https://github.com/bekriebel/fvtt-module-avclient-livekit/releases/latest/download/module.json`
  Then enable it in the world.
- Configure the module in the world's A/V settings. LiveKit Server:
  `Custom`. LiveKit Server Address: `rtc.finfra.party`. API key and
  secret: the shared pair in `manifests/livekit/livekit-app.enc.yaml`
  (read with `sops -d`). The module signs its own tokens with the
  pair, so the Matrix token service `lk-jwt-service` stays out of the
  path. The SFU runs livekit-server 1.13.11, newer than the server
  version the module README names as tested. Test 1 call with 2
  players before a session that needs it.
- The module stores the key pair in the world settings and reads no
  secret from the cluster. After a key rotation (see
  [livekit.md](livekit.md)), update the A/V settings of every world
  that uses the module.
