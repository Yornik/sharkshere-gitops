# Scripts

This directory holds the canonical copy of every host-side script for the sharkshere estate.

Each script runs from a working copy on the agent host (`~/.hermes/scripts/`). Edit the file here first. Copy the updated file to the host after merge.

## Host-side scripts in this directory

| Script | Schedule | Function |
|---|---|---|
| [`hermes-backup.sh`](hermes-backup.sh) | Daily at 04:30 UTC (Hermes cron) | Archives `~/.hermes` and uploads the archive to `hetzner:yornik-hermes-backup/daily`. Keeps 14 remote copies and 2 local copies. |
| [`cluster-health.py`](cluster-health.py) | Every 10 minutes (Hermes cron) | Checks pods, ArgoCD apps, PVCs, CloudNativePG clusters, and Alertmanager. Reports faults that persist for 60 minutes. |
| [`hermes-autoupgrade.sh`](hermes-autoupgrade.sh) | Daily at 06:30 UTC (Hermes cron) | Updates Hermes on the agent host and arms a delayed gateway restart when the code changes. |
| [`gateway-delayed-restart.sh`](gateway-delayed-restart.sh) | On demand (systemd one-shot) | Restarts the Hermes gateway 15 minutes after `hermes-autoupgrade.sh` updates the code. |
| [`sign-security-txt.sh`](sign-security-txt.sh) | On demand (agent host) | Regenerates and clearsigns all per-host `security.txt` entries in `manifests/traefik-config/configmap-security-txt.yaml` from `security-txt-nginx.conf` using the dedicated signing-only key. |

## In-cluster backup and prune scripts

In-cluster backup and prune scripts stay inside `manifests/<app>/` next to their `kustomization.yaml`.

Kustomize enforces `LoadRestrictionsRootOnly` in both CI and ArgoCD. A `configMapGenerator` cannot load files from `../../scripts/`. Keeping a second copy in `scripts/` would create drift.

| Script or manifest | Schedule | Function |
|---|---|---|
| [`manifests/backup-prune/prune.py`](../manifests/backup-prune/prune.py) | Daily at 05:15 and 05:45 UTC | Thins GitLab backup tarballs (`yornik-gitlab-backups`) and Omni etcd snapshots (`omni-yornik`) in Hetzner Object Storage. Unit tests live in `manifests/backup-prune/test_prune.py`. |
| [`manifests/foundry/backup.js`](../manifests/foundry/backup.js) | Daily at 04:25 UTC | Tars the Foundry VTT data volume and uploads it to `yornik-foundry-backups` with S3 multipart upload. |
| [`manifests/grimmory/cronjob-db-backup.yaml`](../manifests/grimmory/cronjob-db-backup.yaml) | Daily at 23:15 Europe/Amsterdam | Dumps the `grimmory` MariaDB database over TCP to `grimmory-backup-ssd` on `truenas-ssd` and keeps 7 weekday copies. |
| [`manifests/jellyfin/cronjob-backup.yaml`](../manifests/jellyfin/cronjob-backup.yaml) | Daily at 23:00 UTC | Inline shell backup of the Jellyfin SQLite database and configuration. |
| [`manifests/matrix/cronjob-backup-tuwunel.yaml`](../manifests/matrix/cronjob-backup-tuwunel.yaml) | Daily at 04:43 UTC | Inline online backup of the Tuwunel RocksDB store. |
| [`manifests/vaultwarden/cronjob-sqlite-backup.yaml`](../manifests/vaultwarden/cronjob-sqlite-backup.yaml) | Daily at 23:30 UTC | Inline SQLite backup of Vaultwarden. |
| `manifests/{shared-pg,openproject,gitlab,soiree}/scheduled-backup.yaml` | Daily at 01:00 to 01:30 UTC | CloudNativePG base backups via barman-cloud to `s3://cnpg-wal/` plus continuous WAL archiving. |
| [`apps/values.yaml`](../apps/values.yaml) (`gitlab` toolbox cron) | Daily at 03:30 UTC | Uploads GitLab repository tarballs to `yornik-gitlab-backups`. |
