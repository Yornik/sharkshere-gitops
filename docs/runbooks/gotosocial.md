# GoToSocial on pub.fedishark.eu: operate, backup, restore runbook

GoToSocial serves the Fediverse instance at `https://pub.fedishark.eu`. The server runs as UID 1000 in namespace `gotosocial` on 3 `truenas-ssd` NFS volumes: `gotosocial-sqlite-ssd` (`/gotosocial/data`), `gotosocial-storage-ssd` (`/gotosocial/storage`) and `gotosocial-cache` (`/gotosocial/.cache`). Outbound email leaves through Resend SMTPS (`smtp.resend.com:465`) as `noreply@yornik.eu`.

The failure mode decides the path. Find yours in the decision table, then follow that section.

## Documents

| Document | What it holds |
|---|---|
| [`../styleguide.md`](../styleguide.md) | Rules for this file and comments. |
| [`../tech/README.md`](../tech/README.md) | Traffic flow, storage classes and inventory. |
| [`../tech/gotosocial.md`](../tech/gotosocial.md) | Architecture, middleware chain, storage, DNS, DANE and known gaps. |
| [`../tech/renovate.md`](../tech/renovate.md) | How Renovate bumps container images. |
| [`nas.md`](nas.md) | Planned TrueNAS restarts and NFS app handling. |
| [`../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md`](../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md) | Traefik `fail2ban` plugin failure dropping `pub.fedishark.eu`. |
| [`../incidents/2026-12-17-traefik-fail2ban-plugin-download-cni-window.md`](../incidents/2026-12-17-traefik-fail2ban-plugin-download-cni-window.md) | Traefik plugin startup failure after network change. |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| Verify service, federation or DNS health | Health check | [A. Health check](#a-health-check) |
| Create, promote, disable or reset a local account | Account admin | [B. Account administration](#b-account-administration) |
| `pub.fedishark.eu` returns 403, 404 or cert error | Edge, bans, TLS | [C. Edge bans, federation and TLS](#c-edge-bans-federation-and-tls) |
| Media PVC fills up or stale remote files accumulate | Media cleanup | [D. Media and status pruning](#d-media-and-status-pruning) |
| Back up before a change or restore corrupted SQLite | Backup and restore | [E. Backup and restore](#e-backup-and-restore) |
| Alert `GoToSocialBackupCronStale` fires | Stale backup CronJob | [GoToSocialBackupCronStale](#gotosocialbackupcronstale) |
| Planned NAS reboot or NFS stall on `sqlite.db` | NAS maintenance | [F. NAS maintenance and SQLite recovery](#f-nas-maintenance-and-sqlite-recovery) |
| Renovate opens a GoToSocial image bump | Upgrade | [G. Upgrades and rollbacks](#g-upgrades-and-rollbacks) |
| Password reset or confirmation email does not arrive | Outbound email | [H. Outbound email (Resend)](#h-outbound-email-resend) |

## Architecture

```mermaid
flowchart LR
  Clients(["Mastodon clients<br/>Remote ActivityPub servers"])
  subgraph Edge["Edge (Hetzner jump hosts)"]
    HAProxy["HAProxy :80 / :443<br/>PROXY v2"]
  end
  Tailscale{{"Tailscale mesh"}}
  subgraph Home["Home cluster (Talos)"]
    Traefik["Traefik (2 replicas)<br/>TLS (cert-manager DNS-01)<br/>security-headers, rate-limit, fail2ban, no-compression"]
    subgraph NS["namespace gotosocial"]
      Svc["Service gotosocial :8080 / :9464<br/>pub.fedishark.eu"]
      Pod["Pod gotosocial<br/>UID 1000, Recreate"]
      Backup["CronJob gotosocial-sqlite-backup<br/>23:35 Europe/Amsterdam"]
      Sec["Secret gotosocial-smtp"]
    end
  end
  subgraph NAS["TrueNAS (truenas-ssd NFS)"]
    DBPVC[("gotosocial-sqlite-ssd (5 Gi)<br/>/gotosocial/data/sqlite.db")]
    MediaPVC[("gotosocial-storage-ssd (50 Gi)<br/>/gotosocial/storage")]
    CachePVC[("gotosocial-cache (5 Gi)<br/>/gotosocial/.cache")]
  end
  Resend(["Resend SMTP<br/>smtp.resend.com:465"])

  Clients -->|HTTPS| HAProxy -->|"PROXY v2"| Tailscale --> Traefik --> Svc --> Pod
  Sec -.-> Pod
  Pod --> DBPVC
  Backup -.-> DBPVC
  Pod --> MediaPVC
  Pod --> CachePVC
  Pod -->|"SMTPS :465"| Resend
```

## A. Health check

Run these checks after an upgrade, a NAS reboot or a Traefik restart.

1. List the namespace resources:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial get pods,pvc,svc,cronjob,servicemonitor,ingressroute,middleware
   ```

   Expected result: 1 `Running` pod (`1/1`), 3 `Bound` PVCs, 1 `CronJob`, 1 `ServiceMonitor`, 2 IngressRoutes (`gotosocial`, `gotosocial-web`) and 3 middlewares.

2. Query the public HTTP endpoints:

   ```console
   curl -sS -o /dev/null -w 'livez=%{http_code}\n' https://pub.fedishark.eu/livez
   curl -sS -o /dev/null -w 'readyz=%{http_code}\n' https://pub.fedishark.eu/readyz
   curl -sS -o /dev/null -w 'security_txt=%{http_code}\n' https://pub.fedishark.eu/.well-known/security.txt
   curl -sS https://pub.fedishark.eu/api/v1/instance | jq '{uri, version, registrations, stats}'
   curl -sS 'https://pub.fedishark.eu/.well-known/webfinger?resource=acct:yornik@pub.fedishark.eu' | jq '{subject}'
   ```

   Expected result: all 3 status probes return `200`, `/api/v1/instance` returns `pub.fedishark.eu`, and WebFinger returns `acct:yornik@pub.fedishark.eu`.

3. Query the public CNAME record:

   ```console
   dig +short @1.1.1.1 pub.fedishark.eu CNAME
   ```

   Expected result: `jump.fedishark.eu.`.

4. Query the DANE TLSA record:

   ```console
   dig +short @1.1.1.1 _443._tcp.pub.fedishark.eu TLSA
   ```

   Expected result: a `3 1 1` SPKI SHA-256 hash.

5. Inspect recent pod logs for database or federation errors:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial logs deploy/gotosocial --tail=50
   ```

## B. Account administration

Registration stays closed (`registrations: false`). Manage local accounts with the `/gotosocial/gotosocial admin` binary inside the running pod. The binary reads all `GTS_*` environment variables automatically.

NOTE: GoToSocial caches account flags and credentials in memory. After `promote`, `demote`, `disable`, `enable` or `password`, restart `deploy/gotosocial` so the change takes effect.

1. List existing local accounts:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin account list
   ```

2. Create a new local account (confirmed automatically):

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin account create \
       --username <username> \
       --email <email> \
       --password '<password>'
   ```

3. Promote or demote an account:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin account promote --username <username>
   ```

   Substitute `demote`, `disable` or `enable` for the matching action.

4. Reset an account password:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin account password \
       --username <username> \
       --password '<new-password>'
   ```

5. Restart GoToSocial so cached account changes load:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial rollout restart deploy/gotosocial
   kubectl --context yornik-sharkshere -n gotosocial rollout status deploy/gotosocial
   ```

   Expected result: the new pod reaches `1/1 Ready`, and the user signs in via a Mastodon client or `https://pub.fedishark.eu/settings/admin/`.

## C. Edge bans, federation and TLS

`fail2ban-gotosocial` bans a client IP for 30 minutes after 15 responses in the `401-403` range within 10 minutes. Because the middleware sits on the full `Host(pub.fedishark.eu)` route, bad OAuth tokens or broken remote ActivityPub fetchers can trigger bans.

1. Inspect Traefik logs for `fail2ban` bans or invalid middleware errors:

   ```console
   kubectl --context yornik-sharkshere -n traefik logs deploy/traefik --tail=100 | grep -iE 'gotosocial|pub\.fedishark|fail2ban'
   ```

2. If Traefik logs report an invalid middleware on `gotosocial`, restart Traefik so it reloads the `fail2ban` plugin cleanly:

   ```console
   kubectl --context yornik-sharkshere -n traefik rollout restart deploy/traefik
   kubectl --context yornik-sharkshere -n traefik rollout status deploy/traefik
   ```

   See [`../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md`](../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md) if the plugin fails again.

3. If a legitimate IP receives `403` from `fail2ban-gotosocial`, wait 30 minutes or restart Traefik to clear ban state.

4. Confirm that GoToSocial logs real client IPs rather than cluster pod IPs (`10.244.x.x`):

   ```console
   kubectl --context yornik-sharkshere -n gotosocial logs deploy/gotosocial --tail=30 | grep 'clientIP='
   ```

   Expected result: external requests log public client IPs; only `kube-probe` logs a `10.244.x.x` IP.

5. Check the consolidated DANE TLSA CronJob (runs every 15 minutes) if a DANE client reports a hash mismatch:

   ```console
   kubectl --context yornik-sharkshere -n external-dns get cronjob dane-updater
   kubectl --context yornik-sharkshere -n external-dns get jobs --sort-by=.metadata.creationTimestamp | grep dane-updater | tail -n 5
   ```

6. If `dane-updater` missed a key rotation, trigger a manual run:

   ```console
   kubectl --context yornik-sharkshere -n external-dns create job --from=cronjob/dane-updater dane-updater-manual
   ```

## D. Media and status pruning

GoToSocial runs its built-in media cleanup daily at `00:00` (`Europe/Amsterdam`) and drops unreferenced remote media older than 1 week. Automatic remote status cleanup stays off by default (`--statuses-cleanup-remote-older-than "0 sec"`).

NOTE: `admin media prune remote` and `admin media prune orphaned` default to `--dry-run=true`. Run the default dry run first, then pass `--dry-run=false` to delete files.

1. Check disk usage across all 3 mounted volumes:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     du -sh /gotosocial/data /gotosocial/storage /gotosocial/.cache
   ```

2. Preview stale cached remote media older than 1 week:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin media prune remote --media-remote-cache-duration "1 week"
   ```

3. Delete stale cached remote media after reviewing the dry-run count:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin media prune remote --media-remote-cache-duration "1 week" --dry-run=false
   ```

4. Delete orphaned files on storage that no database row references:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin media prune orphaned --dry-run=false
   ```

5. If `sqlite.db` grows too large, prune old remote status threads with no local interaction:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin statuses prune remote --statuses-cleanup-remote-older-than "90 days"
   ```

6. Run the disk-usage command from step 1 to verify reclaimed space.

## E. Backup and restore

`CronJob/gotosocial-sqlite-backup` runs nightly at `23:35` (`Europe/Amsterdam`), before the `00:00` TrueNAS ZFS snapshot and off-site Hetzner cloudsync. It runs `keinos/sqlite3:3.55.0` on the same node as `deploy/gotosocial`, copies `sqlite.db` with `.backup`, runs `PRAGMA integrity_check` and saves `/gotosocial/data/backups/sqlite-<Day>.db.gz` (7-day weekday rotation).

All 3 PVCs carry `argocd.argoproj.io/sync-options: Prune=false`.

WARNING: Removing the `gotosocial` entry from `apps/values.yaml` still deletes all PVCs through the Application finalizer because `truenas-ssd` uses `reclaimPolicy: Delete`.

### Run a manual SQLite backup before risky changes

1. Start an immediate backup job from the CronJob template:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial create job \
     --from=cronjob/gotosocial-sqlite-backup gotosocial-sqlite-backup-manual
   ```

2. Wait for the manual backup job to finish:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial wait \
     --for=condition=complete job/gotosocial-sqlite-backup-manual --timeout=300s
   ```

3. Read the job logs to confirm integrity check completion:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial logs job/gotosocial-sqlite-backup-manual
   ```

   Expected result: `backup OK: /mnt/backups/sqlite-<Day>.db.gz (<size>)`.

4. Remove the manual job object once finished:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial delete job gotosocial-sqlite-backup-manual
   ```

### GoToSocialBackupCronStale

`PrometheusRule/gotosocial-alerts` fires `GoToSocialBackupCronStale` when `CronJob/gotosocial-sqlite-backup` does not schedule a Job for more than 26 hours.

1. Check the CronJob schedule, `SUSPEND` column and last schedule timestamp:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial get cronjob gotosocial-sqlite-backup
   ```

2. List recent backup Jobs and inspect any stalled or failed pods:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial get jobs --sort-by=.metadata.creationTimestamp | grep gotosocial-sqlite-backup | tail -n 5
   ```

3. If `SUSPEND` reads `True`, check git and ArgoCD for why it changed, then resume it through git.

4. If `deploy/gotosocial` is scaled to 0 or unscheduled, restore `deploy/gotosocial` first because the CronJob uses required `podAffinity` to `app: gotosocial`.

5. Trigger a manual backup job using the steps in [Run a manual SQLite backup before risky changes](#run-a-manual-sqlite-backup-before-risky-changes).

### Take a logical export before risky changes

1. Export logical instance data to the data PVC:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     /gotosocial/gotosocial admin export --path /gotosocial/data/export-$(date +%F).json
   ```

2. Copy the export file off the cluster to your workstation:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial cp \
     "$(kubectl --context yornik-sharkshere -n gotosocial get pod -l app=gotosocial -o jsonpath='{.items[0].metadata.name}'):/gotosocial/data/export-$(date +%F).json" \
     ./gotosocial-export-$(date +%F).json
   ```

3. Remove the temporary export file from the pod so private actor keys do not linger on the PVC:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial exec deploy/gotosocial -- \
     rm -f /gotosocial/data/export-$(date +%F).json
   ```

### Restore `sqlite.db` from a nightly backup or TrueNAS ZFS snapshot

WARNING: Scaling GoToSocial to 0 stops federation and API access until restore completes. Do not copy over `sqlite.db` while GoToSocial is running; concurrent WAL writes corrupt the restored database.

1. Pause ArgoCD automated sync on `gotosocial`:

   ```console
   kubectl --context yornik-sharkshere -n argocd patch application gotosocial \
     --type merge -p '{"spec":{"syncPolicy":{"automated":null}}}'
   ```

2. Scale GoToSocial to 0:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial scale deploy/gotosocial --replicas=0
   ```

3. Wait for the GoToSocial pod to terminate:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial wait --for=delete pod -l app=gotosocial --timeout=60s
   ```

4. Find the backing PV volume name for `gotosocial-sqlite-ssd`:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial get pvc gotosocial-sqlite-ssd -o jsonpath='{.spec.volumeName}{"\n"}'
   ```

5. On TrueNAS, locate the dataset under `ssd_pool` matching that PV name.

6. Choose the restore source in that dataset:

   - From a nightly online backup: decompress `backups/sqlite-<Day>.db.gz` into `sqlite.db` (owned by `1000:1000`) and delete `sqlite.db-wal` and `sqlite.db-shm`.
   - From a ZFS snapshot under `.zfs/snapshot/`: copy `sqlite.db`, `sqlite.db-wal` and `sqlite.db-shm`, preserving `1000:1000` ownership. Delete leftover `-wal` and `-shm` files if the snapshot has none.

7. Scale GoToSocial back to 1:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial scale deploy/gotosocial --replicas=1
   ```

8. Wait for the rollout to reach `Ready`:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial rollout status deploy/gotosocial
   ```

9. Re-enable ArgoCD automated sync on `gotosocial`:

   ```console
   kubectl --context yornik-sharkshere -n argocd patch application gotosocial \
     --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true,"selfHeal":true}}}}'
   ```

10. Run [A. Health check](#a-health-check) to verify startup migrations, probes and WebFinger.

## F. NAS maintenance and SQLite recovery

GoToSocial keeps SQLite in WAL mode on `truenas-ssd` NFS. Short NAS hiccups stall I/O until NFS returns, while long updates or NFS restarts risk database lock errors.

1. Before long TrueNAS maintenance or NFS updates, pause ArgoCD sync per [`nas.md`](nas.md) step 5.

2. Scale `deploy/gotosocial` to 0 per [`nas.md`](nas.md) step 5.

3. After TrueNAS reports `nfs` as `RUNNING`, scale `deploy/gotosocial` back to 1.

4. Re-enable ArgoCD automated sync per [`nas.md`](nas.md).

5. If GoToSocial logs `database is locked` or NFS I/O errors after an outage, restart the pod cleanly:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial rollout restart deploy/gotosocial
   kubectl --context yornik-sharkshere -n gotosocial rollout status deploy/gotosocial
   ```

6. If startup fails with SQLite corruption errors, restore `sqlite.db` from a TrueNAS snapshot via [E. Backup and restore](#e-backup-and-restore).

## G. Upgrades and rollbacks

Renovate opens pull requests when new `superseriousbusiness/gotosocial` releases ship. GoToSocial runs SQLite schema migrations automatically during startup.

WARNING: GoToSocial schema migrations do not support automatic downgrade. Take a snapshot or backup before merging a minor version bump.

1. Read the GoToSocial release notes for breaking config flags, deprecations or required intermediate versions.

2. Take a pre-upgrade TrueNAS snapshot of `gotosocial-sqlite-ssd`, or run an export from [E. Backup and restore](#e-backup-and-restore).

3. Merge the Renovate pull request so ArgoCD rolls out the new image with `strategy.type: Recreate`.

4. Wait for the new pod rollout to finish:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial rollout status deploy/gotosocial
   ```

5. Inspect startup logs for migration completion:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial logs deploy/gotosocial --tail=40
   ```

   Expected result: logs report migration completion (or `there are no new migrations to run`) and `/readyz` returns `200`.

6. If a new version fails after migrating SQLite, revert the image tag in git.

7. Restore the pre-upgrade `sqlite.db` snapshot per [E. Backup and restore](#e-backup-and-restore).

## H. Outbound email (Resend)

GoToSocial sends email through `smtp.resend.com:465` using username `resend`, sender `noreply@yornik.eu` and password from `Secret/gotosocial-smtp`.

1. Verify that `Secret/gotosocial-smtp` contains key `smtp-password` without printing the value:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial get secret gotosocial-smtp -o json | jq -r '.data | keys[]'
   ```

   Expected result: `smtp-password`.

2. Inspect GoToSocial logs for SMTP connection or authentication errors:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial logs deploy/gotosocial --tail=200 | grep -iE 'smtp|mail|resend'
   ```

3. If Resend rejects the key, rotate `manifests/gotosocial/smtp-secret.enc.yaml` with SOPS.

4. Open a pull request with the encrypted update so ArgoCD syncs the new Secret.

5. After ArgoCD syncs the updated Secret, restart GoToSocial so it loads the new `GTS_SMTP_PASSWORD` value:

   ```console
   kubectl --context yornik-sharkshere -n gotosocial rollout restart deploy/gotosocial
   kubectl --context yornik-sharkshere -n gotosocial rollout status deploy/gotosocial
   ```
