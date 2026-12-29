# Grimmory on books.yornik.eu: deploy, operate, restore runbook

Grimmory serves the digital book, comic and audiobook library at
`https://books.yornik.eu`. The server runs as UID 1000 in namespace
`grimmory` on `grimmory-data-ssd` (`/app/data` and `/bookdrop`) and
`grimmory-books-ssd` (`/books`). A dedicated MariaDB 11.8 instance runs
in `deploy/grimmory-mariadb` on `grimmory-mariadb-iscsi`
(`/var/lib/mysql`). A nightly CronJob dumps the database to
`grimmory-backup-ssd` at 23:15 Europe/Amsterdam.

The failure mode decides the path. Find yours in the decision table,
then follow that section.

## Documents

| Document | What it holds |
|---|---|
| [`../styleguide.md`](../styleguide.md) | Rules for this file and comments. |
| [`../tech/README.md`](../tech/README.md) | Traffic flow, storage classes and inventory. |
| [`../tech/books.md`](../tech/books.md) | Books stack: Shelfmark pipeline, metadata providers, storage and MariaDB backups. |
| [`../tech/renovate.md`](../tech/renovate.md) | Why Grimmory bumps wait for a person. |
| [`nas.md`](nas.md) | Planned NAS restarts and iSCSI recovery. |
| [`verification.md`](verification.md) | Claim verification log for this runbook. |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| First deploy: pod waits on init or restarts | First boot | [A. First boot](#a-first-boot) |
| Host does not resolve or browser rejects cert | DNS and TLS | [B. DNS and TLS](#b-dns-and-tls) |
| Login fails with 403 or bans an address | Auth and bans | [C. Auth and bans](#c-auth-and-bans) |
| Send to Kindle fails or does not arrive | Email delivery | [D. Send to Kindle](#d-send-to-kindle) |
| Library data or database is lost | Restore | [E. Restore](#e-restore) |
| MariaDB volume turns read-only after NAS fault | iSCSI read-only | [F. Storage fault](#f-storage-fault) |
| Renovate opens a Grimmory image bump | Upgrade | [G. Upgrades](#g-upgrades) |

## Architecture

```mermaid
flowchart LR
  Clients(["Public users<br/>Kobo / KOReader / OPDS clients"])
  subgraph Edge["Edge (Jump hosts)"]
    HAProxy["Edge HAProxy<br/>PROXY v2"]
  end
  Tailscale{{"Tailscale mesh"}}
  subgraph Home["Home cluster (Talos)"]
    Traefik["Traefik (2 replicas)<br/>TLS termination (cert-manager DNS-01)<br/>rate-limit, security-headers<br/>fail2ban-grimmory on /api/v1/auth/login"]
    subgraph NS["namespace grimmory"]
      Svc["Service grimmory:6060<br/>books.yornik.eu"]
      App["Pod grimmory<br/>UID 1000"]
      DBSvc["Service grimmory-mariadb:3306<br/>ClusterIP"]
      DB["Pod grimmory-mariadb<br/>UID 999"]
      Backup["CronJob grimmory-db-backup<br/>23:15 Europe/Amsterdam"]
    end
  end
  subgraph TrueNAS["TrueNAS storage"]
    DataPVC[("grimmory-data-ssd<br/>truenas-ssd NFS")]
    BooksPVC[("grimmory-books-ssd<br/>truenas-ssd NFS")]
    DBPVC[("grimmory-mariadb-iscsi<br/>truenas-ssd-iscsi iSCSI zvol")]
    BackupPVC[("grimmory-backup-ssd<br/>truenas-ssd NFS")]
  end
  Resend(["Resend SMTP<br/>smtp.resend.com:465"])

  Clients -->|HTTPS| HAProxy -->|"PROXY v2"| Tailscale --> Traefik --> Svc --> App
  App -->|"/app/data, /bookdrop"| DataPVC
  App -->|"/books"| BooksPVC
  App -->|"TCP 3306"| DBSvc --> DB
  DB -->|"/var/lib/mysql"| DBPVC
  Backup -->|"dump"| DBSvc
  Backup -->|"write dump"| BackupPVC
  App -->|"Send-to-Kindle<br/>SMTPS :465"| Resend
```

## A. First boot

MariaDB starts first and initializes the `grimmory` schema. Grimmory
runs `wait-for-mariadb` until port 3306 accepts TCP connections, then
runs Flyway migrations. The startup probe budgets 5 minutes for this
step.

1. Check both Deployments:

   ```console
   kubectl --context yornik-sharkshere -n grimmory rollout status deploy/grimmory-mariadb
   kubectl --context yornik-sharkshere -n grimmory rollout status deploy/grimmory
   ```

2. Claim the admin account immediately via a local port-forward so no
   bot claims `/api/v1/setup` after certificate issuance:

   ```console
   kubectl --context yornik-sharkshere -n grimmory port-forward svc/grimmory 6060:6060
   ```

3. Open `http://localhost:6060` in a browser and create the admin account.
4. Create a library pointing to `/books`.
5. Check the public health endpoint:

   ```console
   curl -fsS https://books.yornik.eu/api/v1/healthcheck
   ```

NOTE: Do not create a library outside `/books`. Only `/books` and
`/bookdrop` persist on volumes across pod restarts.

## B. DNS and TLS

`manifests/grimmory/service.yaml` publishes `books.yornik.eu` through
ExternalDNS as a CNAME to `jump.fedishark.eu`. `cert-manager` issues
`Certificate/grimmory-tls` via Cloudflare DNS-01, and consolidated
`cronjob/dane-updater` publishes `_443._tcp.books.yornik.eu` every 15 minutes.

1. Check DNS resolution:

   ```console
   dig +short books.yornik.eu
   ```

2. Check that `Certificate/grimmory-tls` is Ready:

   ```console
   kubectl --context yornik-sharkshere -n grimmory describe certificate grimmory-tls
   ```

3. After the HTTPS endpoint answers, trigger the consolidated DANE CronJob once:

   ```console
   kubectl --context yornik-sharkshere -n external-dns create job dane-updater-manual --from=cronjob/dane-updater
   ```

## C. Auth and bans

`fail2ban-grimmory` watches `/api/v1/auth/login` only. It bans an
address for 1 hour after 30 responses with status 401 to 403 inside 10
minutes. OPDS, Kobo and KOReader sync endpoints skip fail2ban so a
stale token on a reader behind NAT does not lock out a household.

1. If an address hits the ban, check the Traefik logs:

   ```console
   kubectl --context yornik-sharkshere -n traefik logs deploy/traefik --since=30m | grep -i books.yornik.eu
   ```

2. To clear all active fail2ban bans immediately, restart Traefik:

   ```console
   kubectl --context yornik-sharkshere -n traefik rollout restart deploy/traefik
   ```

## D. Send to Kindle

Grimmory sends books to a Kindle over SMTP. `yornik.eu` already
publishes SPF, DKIM and DMARC records for Resend through
`mail-updater-yornik`.

1. Open Grimmory as an admin.
2. Open **Settings**, then **Email**.
3. Add an email provider with these values:

   | Field | Value |
   |---|---|
   | Host | `smtp.resend.com` |
   | Port | `465` |
   | Username | `resend` |
   | Password | Resend API key |
   | From address | `books@yornik.eu` |
   | TLS / SSL | Enabled |

4. Add your `@kindle.com` address as a recipient.
5. In your Amazon account under **Manage Your Content and Devices**,
   add `books@yornik.eu` to the Approved Personal Document E-mail List.

NOTE: Kindle accepts EPUB files through Send to Kindle. It converts
them on delivery.

## E. Restore

`grimmory-db-backup` writes 7 rotating weekday dumps (`grimmory-Mon.sql.gz`
to `grimmory-Sun.sql.gz`) onto `grimmory-backup-ssd`. `grimmory-data-ssd`
and `grimmory-books-ssd` sit on `truenas-ssd` under NAS ZFS snapshots.

1. Run a manual backup before any risky change:

   ```console
   kubectl --context yornik-sharkshere -n grimmory create job grimmory-backup-manual --from=cronjob/grimmory-db-backup
   ```

2. To restore a database dump, scale Grimmory to 0 first so Flyway and
   Hibernate stop writing:

   ```console
   kubectl --context yornik-sharkshere -n grimmory scale deploy/grimmory --replicas=0
   ```

3. Run a one-off restore Pod that mounts the RWO `grimmory-backup-ssd`
   volume and streams the chosen weekday dump into `grimmory-mariadb`:

   ```console
   kubectl --context yornik-sharkshere -n grimmory apply -f - << 'EOF'
   apiVersion: v1
   kind: Pod
   metadata:
     name: grimmory-db-restore
     namespace: grimmory
   spec:
     restartPolicy: Never
     automountServiceAccountToken: false
     securityContext:
       runAsNonRoot: true
       runAsUser: 999
       runAsGroup: 999
       fsGroup: 999
       seccompProfile:
         type: RuntimeDefault
     containers:
       - name: restore
         image: public.ecr.aws/docker/library/mariadb:11.8.9@sha256:6e562000e74ce36a9c7cc1302e462c271e3e3a5e0e7ae0ec2ab5f71f0f586f02
         env:
           - name: MARIADB_ROOT_PASSWORD
             valueFrom:
               secretKeyRef:
                 name: grimmory-mariadb
                 key: MARIADB_ROOT_PASSWORD
           - name: MARIADB_DATABASE
             valueFrom:
               secretKeyRef:
                 name: grimmory-mariadb
                 key: MARIADB_DATABASE
         command:
           - /bin/bash
           - -c
           - |
             set -euo pipefail
             ls -lh /backup
             gzip -dc /backup/grimmory-Mon.sql.gz | \
               mariadb -h grimmory-mariadb -u root -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE"
         securityContext:
           allowPrivilegeEscalation: false
           readOnlyRootFilesystem: true
           capabilities:
             drop: ["ALL"]
         volumeMounts:
           - name: backup
             mountPath: /backup
             readOnly: true
     volumes:
       - name: backup
         persistentVolumeClaim:
           claimName: grimmory-backup-ssd
   EOF
   ```

   NOTE: Replace `grimmory-Mon.sql.gz` with the weekday dump you want
   to restore.

4. Watch the restore Pod finish, read its logs, then delete it so
   `grimmory-backup-ssd` detaches before the next nightly backup:

   ```console
   kubectl --context yornik-sharkshere -n grimmory wait --for=condition=Succeeded pod/grimmory-db-restore --timeout=300s
   kubectl --context yornik-sharkshere -n grimmory logs pod/grimmory-db-restore
   kubectl --context yornik-sharkshere -n grimmory delete pod/grimmory-db-restore
   ```

5. Scale Grimmory back to 1:

   ```console
   kubectl --context yornik-sharkshere -n grimmory scale deploy/grimmory --replicas=1
   ```

WARNING: Do not delete `grimmory-mariadb-iscsi`, `grimmory-data-ssd`,
`grimmory-books-ssd` or `grimmory-backup-ssd` by hand. Both storage
classes use `reclaimPolicy: Delete`, so deleting a PVC destroys its
TrueNAS volume.

## F. Storage fault

`grimmory-mariadb` writes to an iSCSI zvol (`grimmory-mariadb-iscsi`).
An unplanned NAS outage or an unpaused NAS restart can turn that ext4
mount read-only while the pod still reports `Running`.

1. Follow [`nas.md`](nas.md) before any planned NAS restart and scale
   `deploy/grimmory` and `deploy/grimmory-mariadb` to 0.
2. After an unplanned NAS outage, restart `deploy/grimmory-mariadb`
   first, then `deploy/grimmory`:

   ```console
   kubectl --context yornik-sharkshere -n grimmory rollout restart deploy/grimmory-mariadb
   kubectl --context yornik-sharkshere -n grimmory rollout status deploy/grimmory-mariadb
   kubectl --context yornik-sharkshere -n grimmory rollout restart deploy/grimmory
   ```

## G. Upgrades

Renovate tracks `ghcr.io/grimmory-tools/grimmory` with `automerge` off
because each startup runs Flyway schema migrations.

1. Read the release notes for the target tag in
   `grimmory-tools/grimmory`.
2. Trigger a manual database backup per [E. Restore](#e-restore).
3. Merge the Renovate pull request and watch `deploy/grimmory` roll out.

## How to rotate secrets

`manifests/grimmory/mariadb-secret.enc.yaml` holds `MARIADB_ROOT_PASSWORD`,
`MARIADB_PASSWORD`, `MARIADB_USER` and `MARIADB_DATABASE`.

1. Update the rotated password in MariaDB first (`ALTER USER`).
2. Edit the encrypted secret in place:

   ```console
   sops manifests/grimmory/mariadb-secret.enc.yaml
   ```

3. Commit and merge the pull request.
4. Restart `grimmory-mariadb` and `grimmory` so pods read the new Secret
   environment values:

   ```console
   kubectl --context yornik-sharkshere -n grimmory rollout restart deploy/grimmory-mariadb deploy/grimmory
   ```

## How to undo

WARNING: Removing `grimmory` from `apps/values.yaml` makes ArgoCD
delete the Application and its namespace. Deleting the namespace
destroys all PVCs and their TrueNAS volumes even with `Prune=false`.
Back up `/books`, `/app/data` and the database dump first.

1. Remove `grimmory` from `apps/values.yaml` and delete
   `manifests/grimmory/`.
2. Remove `books.yornik.eu` from `targets.tsv` in
   `manifests/external-dns/configmap-dane-updater-script.yaml`.
3. Remove `books.yornik.eu` from
   `manifests/traefik-config/security-txt-nginx.conf` and re-run
   `./scripts/sign-security-txt.sh`.
4. Remove the `grimmory` rule from `renovate.json5`.
5. Merge the pull request, wait for ArgoCD to sync, then delete the
   `books.yornik.eu` CNAME, its `reg-cname-books.yornik.eu` TXT record,
   and `_443._tcp.books.yornik.eu` TLSA record in Cloudflare.
