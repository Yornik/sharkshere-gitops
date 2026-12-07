#!/bin/bash
# This file is the canonical copy. It runs on the agent host as the Hermes
# cron job, with its working copy at ~/.hermes/scripts/hermes-backup.sh.
# Change it here first, then copy the change to the host.
#
# The rclone remote 'hetzner' lives on the host in
# ~/.config/rclone/rclone.conf. The Hetzner Object Storage credentials
# behind it are the SOPS Secret manifests/soiree/secret-s3-wal.enc.yaml.
# Rebuild the remote from that Secret if the host copy is lost.
# Nightly full backup of the Hermes home -> Hetzner S3.
# Silent on success (no stdout = no cron delivery); prints errors on failure.
set -u
LOCAL_DIR=/home/yornik/backups/hermes
BUCKET=hetzner:yornik-hermes-backup/daily
KEEP_BUCKET=14
KEEP_LOCAL=2

mkdir -p "$LOCAL_DIR"
TS=$(date +%Y%m%d-%H%M%S)
ZIP="$LOCAL_DIR/hermes-backup-$TS.zip"

BACKUP_RC=0
if ! hermes backup -o "$ZIP" -k "$KEEP_LOCAL" >"$LOCAL_DIR/last-run.log" 2>&1; then
    BACKUP_RC=1
    echo "hermes backup exited 1 $(date -u +%FT%TZ); see ~/.hermes/cron/output or $LOCAL_DIR/last-run.log"
fi

# hermes backup keeps the archive when a single file fails its safe copy.
# A 99.8 percent complete offsite copy beats no offsite copy, so the
# upload must run even on a nonzero exit. The failed-files list stays in
# last-run.log and the run still reports exit 1 at the end. See
# docs/incidents/2026-12-06-hermes-backup-offsite-gap.md.
if [ ! -s "$ZIP" ]; then
    echo "no archive at $ZIP; nothing to upload $(date -u +%FT%TZ)"
    exit 1
fi

if ! rclone copy "$ZIP" "$BUCKET/" --s3-chunk-size 64M; then
    echo "rclone upload of $ZIP to $BUCKET failed $(date -u +%FT%TZ)"
    exit 1
fi

# Prune remote: keep the newest $KEEP_BUCKET backups (names sort chronologically)
OLD=$(rclone lsf "$BUCKET/" | sort | head -n -"$KEEP_BUCKET")
for f in $OLD; do
    rclone deletefile "$BUCKET/$f" >/dev/null 2>&1
done

# Verify this run's object is the newest one in the bucket. Names sort
# chronologically, so the check catches a silent upload failure and a
# prune that ate the new object. A bucket that holds only stale objects
# must fail the run.
NEWEST=$(rclone lsf "$BUCKET/" | sort | tail -1)
if [ "$NEWEST" != "$(basename "$ZIP")" ]; then
    echo "remote freshness check failed: newest object is $NEWEST, expected $(basename "$ZIP") $(date -u +%FT%TZ)"
    exit 1
fi

if [ "$BACKUP_RC" -ne 0 ]; then
    echo "backup completed with failed files; the archive is on the remote $(date -u +%FT%TZ)"
    grep -A5 'could not be added' "$LOCAL_DIR/last-run.log" | head -8
    exit 1
fi

exit 0
