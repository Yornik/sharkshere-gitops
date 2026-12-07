# The nightly Hermes backup uploaded nothing to the S3 bucket for two nights

**Date:** 2026-12-06
**Component:** `hermes-backup` cron job (`scripts/hermes-backup.sh`), Hetzner Object Storage remote
**Severity:** no data loss. The remote bucket kept its last object from 2026-12-05. The remote backup gap lasted about 55 hours (2026-12-05 03:31 UTC to 2026-12-07 10:13 UTC). The operator found the gap by hand.

## Effect

The backup cron ran on schedule on 2026-12-06 and 2026-12-07. Both runs made a full local archive and then exited with code 1 before the upload step. The `rclone` upload never ran. The bucket `hetzner:yornik-hermes-backup/daily` kept 3 objects, the newest from 2026-12-05. Every state change in the Hermes home from 2026-12-05 03:31 to 2026-12-07 10:13 had no offsite point-in-time copy. The final state of that window is covered by the 2026-12-07 full archive.

The failure alert worked. The cron reported its exit code 1 to the operator each night. The alert text named the local failure but did not state that the remote copy was now stale.

## Cause

The chain had three links.

1. The host migration of 2026-12-05 left a SQLite WAL salvage directory inside `~/.hermes`: `state.db.retired-wal-20261205-210705-1462/`. See [2026-12-05-hermes-host-migration.md](2026-12-05-hermes-host-migration.md). The migration wrote a `manifest.json` next to it. The manifest records the captured WAL frames and their generation. The frames belong to the retired generation. The manifest requires an inspection with `hermes sessions recover --inspect-only` before any other tool opens the image.

2. The image in that directory is not readable as a whole. The WAL frames and the copied main file do not match. `hermes backup` runs a SQLite safe copy on every `*.db` file it packs. The safe copy failed on this one file, and the archive kept the remaining 1079 of 1080 files. But `hermes backup` exits 1 when one file fails. The cron script treats every nonzero exit as fatal and aborts. A 99.8 percent complete archive, 53 MB, was thrown away twice.

3. Nothing checked the remote bucket. The script has no freshness check, and no other job reads the bucket. The exit-code alert was the only signal, and it pointed at the local file, not at the missing upload.

A fourth link made the record worse. During the diagnosis on 2026-12-06 the agent opened the salvage image without the inspect step the manifest requires. The open applied one stale WAL frame, and SQLite truncated the image from 150 MB to 434 KB. The image was already un-copyable before that. The truncation removed the option to inspect it later. The manifest stayed intact and records the original content hash.

## Correction

The agent quarantined the salvage directory out of the backup scan path:

```bash
mv /home/yornik/.hermes/state.db.retired-wal-20261205-210705-1462 \
   /home/yornik/quarantine-hermes/
```

The agent reran the cron job. The run made a complete archive, uploaded it, and pruned the local copies. The bucket then listed `hermes-backup-20261207-101255.zip` as the newest object. The verification reads:

- `hermes cron run 0271f7344e82`: `Ran now: succeeded.`
- `rclone lsf hetzner:yornik-hermes-backup/daily/`: 4 objects, newest 2026-12-07.
- `~/.hermes/cron/output/0271f7344e82/`: no failed-files list in the last run log.

The salvage directory stays at `/home/yornik/quarantine-hermes/` until the operator deletes it.

## Prevention

1. The cron script must not discard a kept archive. When `hermes backup` exits nonzero but leaves an archive, the script should upload the archive and report the failed-files list. Only a run with no archive skips the upload. This change is a candidate pull request for `scripts/hermes-backup.sh`.

2. A freshness check must watch the remote. A small check reads the newest object name in the bucket and alarms when it is older than 26 hours. This closes the class of failures where the local run works, the upload breaks, and no alert fires.

3. WAL salvage directories must not sit in the backup scan path. A future migration must quarantine them out of `~/.hermes` at once, or the migration runbook gains that step. The manifest of a salvage directory carries the decision, and the runbook must point the operator at it.

4. Diagnostic rule for WAL snapshots: open them only through `hermes sessions recover --inspect-only`. A plain SQLite open can apply a stale WAL frame and truncate the image. The manifest warns about this, and the warning exists for this reason.

## Evidence

- Cron failures: exit code 1 at 2026-12-06T03:30:39Z and 2026-12-07T03:30:35Z; log line `Archive kept, but 1 file(s) could not be added: state.db.retired-wal-20261205-210705-1462/state.db: SQLite safe copy failed`.
- Bucket state at detection: 3 objects, newest `hermes-backup-20261205-033058.zip`.
- Salvage manifest: `trigger: close`, `pid 1462`, captured 2026-12-05T21:07:05Z, `mode: copied`, main sha256 `ee5a19d42a129420b86ecaae4787ed38bf665c9ad4ad830fad22917812f9e720`.
- Image damage: main file shrank from 150503424 to 434176 bytes during the diagnosis; post-damage sha256 `1239e6c4ef65f2da05142606665fcd7ca4dc3f3dedf6ecb1b35f886ac1af4f3b` no longer matches the manifest.
- Inspection: `hermes sessions recover --inspect-only` reported `recoverable: false`; tables `sessions` and `messages` not completely readable.
- Recovery upload: `hermes-backup-20261207-101255.zip`, 53023247 bytes, listed in the bucket after the rerun.
