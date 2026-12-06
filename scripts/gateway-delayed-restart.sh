#!/bin/bash
# This file is the canonical copy. It runs on the agent host as a one-shot
# unit, with its working copy at
# ~/.hermes/scripts/gateway-delayed-restart.sh. The unit is armed by
# hermes-autoupgrade.sh. Change this file here first, then copy the change
# to the host.
#
# Detached one-shot: restart the gateway 15 minutes after a successful
# autoupgrade. Created by systemd-run, so it runs OUTSIDE the gateway
# process. Guarded by a marker file that only hermes-autoupgrade.sh
# writes after verifying the code actually changed; the marker is consumed
# so the restart happens at most once per upgrade.
set -u
MARKER=/home/yornik/backups/hermes/restart-pending.marker
if [ ! -f "$MARKER" ]; then
    echo "$(date -u +%FT%TZ) no restart marker — skipping"
    exit 0
fi
rm -f "$MARKER"
OLD_ID=$(cat "$MARKER" 2>/dev/null || true)
echo "$(date -u +%FT%TZ) restarting gateway after upgrade (marker $OLD_ID)"
exec systemctl --user restart hermes-gateway
