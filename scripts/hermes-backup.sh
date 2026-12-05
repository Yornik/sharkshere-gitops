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

if ! hermes backup -o "$ZIP" -k "$KEEP_LOCAL" >"$LOCAL_DIR/last-run.log" 2>&1; then
    echo "hermes backup failed $(date -u +%FT%TZ); see ~/.hermes/cron/output or $LOCAL_DIR/last-run.log"
    tail -5 "$LOCAL_DIR/last-run.log"
    exit 1
fi

# Upload the fresh backup
if ! rclone copy "$ZIP" "$BUCKET/" --s3-chunk-size 64M; then
    echo "rclone upload of $ZIP to $BUCKET failed $(date -u +%FT%TZ)"
    exit 1
fi

# Prune remote: keep the newest $KEEP_BUCKET backups (names sort chronologically)
OLD=$(rclone lsf "$BUCKET/" | sort | head -n -"$KEEP_BUCKET")
for f in $OLD; do
    rclone deletefile "$BUCKET/$f" >/dev/null 2>&1
done

# Verify the upload landed
N=$(rclone lsf "$BUCKET/" | wc -l)
if [ "$N" -lt 1 ]; then
    echo "remote verification failed: $BUCKET looks empty after upload $(date -u +%FT%TZ)"
    exit 1
fi

exit 0
