#!/bin/bash
# This file is the canonical copy. It runs on the agent host as the Hermes
# cron job, with its working copy at ~/.hermes/scripts/hermes-autoupgrade.sh.
# Change it here first, then copy the change to the host.
#
# Daily auto-upgrade of Hermes. Silent on success, no chat delivery.
# Runs hermes update WITHOUT restarting the gateway; if the code actually
# changed, writes a marker and schedules a DETACHED one-shot systemd unit
# that restarts the gateway 15 minutes later (outside the gateway process,
# so the restart can never interrupt a live agent turn).
set -u
REPO=/home/yornik/.hermes/hermes-agent
LOGDIR=/home/yornik/backups/hermes
LOG="$LOGDIR/autoupgrade.log"
MARKER="$LOGDIR/restart-pending.marker"
HELPER=/home/yornik/.hermes/scripts/gateway-delayed-restart.sh
mkdir -p "$LOGDIR"

OLD=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)

if ! hermes update --yes --no-gateway-restart >>"$LOG" 2>&1; then
    echo "hermes update failed $(date -u +%FT%TZ); see $LOG"
    tail -5 "$LOG"
    exit 1
fi

NEW=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)

if [ "$OLD" = "$NEW" ]; then
    # Nothing changed: make sure no stale restart marker survives
    rm -f "$MARKER"
    exit 0
fi

# Code changed: leave the marker and arm the detached restart
OLD_ID=$(echo "$OLD" | head -c 12)
NEW_ID=$(echo "$NEW" | head -c 12)
echo "$OLD_ID -> $NEW_ID" >"$MARKER"
UNIT="hermes-delayed-restart-$(date +%s)"
if systemd-run --user --on-active=15min --unit="$UNIT" "$HELPER" >>"$LOG" 2>&1; then
    echo "updated $OLD_ID -> $NEW_ID; gateway restart in 15 min ($UNIT)"
    exit 0
else
    echo "updated $OLD_ID -> $NEW_ID but systemd-run FAILED — restart the gateway manually"
    exit 1
fi
