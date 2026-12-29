# GoToSocial

This file describes the Fediverse deployment of the cluster. It covers GoToSocial on `pub.fedishark.eu`, the companion `fedishark.eu` landing site, edge middleware, storage, outbound email, DNS automation and operations. We verified the live cluster state on 2026-12-26.

## Documents

| Document | Read it when |
|---|---|
| [`../styleguide.md`](../styleguide.md) | You write or edit documents and manifest comments. |
| [`README.md`](README.md) | You need the storage classes or the application inventory. |
| [`../runbooks/gotosocial.md`](../runbooks/gotosocial.md) | You check health, manage accounts, prune media, back up, restore or upgrade GoToSocial. |
| [`../runbooks/nas.md`](../runbooks/nas.md) | You restart or update TrueNAS while SQLite workloads run on NFS. |
| [`monitoring.md`](monitoring.md) | You check metrics, logs or alert gaps. |
| [`renovate.md`](renovate.md) | You review or merge Renovate image bumps. |
| [`../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md`](../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md) | You investigate a dropped `fail2ban` router on `pub.fedishark.eu`. |
| [`../incidents/2026-12-17-traefik-fail2ban-plugin-download-cni-window.md`](../incidents/2026-12-17-traefik-fail2ban-plugin-download-cni-window.md) | You investigate Traefik startup middleware failures after a network change. |

## At a glance

| Item | Value |
|---|---|
| Server | GoToSocial (`superseriousbusiness/gotosocial:0.22.6`), 1 replica, `Recreate` strategy. |
| Namespace | `gotosocial` for GoToSocial; `fedishark` for the static landing site. |
| Zone | `fedishark.eu`, hosted on Cloudflare with DNSSEC enabled. |
| Public hosts | `pub.fedishark.eu` (GoToSocial API, ActivityPub, WebFinger, admin panel) and `fedishark.eu` / `www.fedishark.eu` (static landing page). |
| Account handles | `@user@pub.fedishark.eu`. `GTS_ACCOUNT_DOMAIN` stays unset, so the host domain sets account handles and cannot change after first boot. |
| Registration | Closed (invite-only / CLI-created). 1 local admin account (`yornik`). |
| Clients | No built-in timeline web UI. Third-party Mastodon-compatible clients use OAuth2 and the Mastodon API; admins use `/settings/admin/`. |
| Database | SQLite in WAL mode at `/gotosocial/data/sqlite.db` on `gotosocial-sqlite-ssd` (5 Gi, `truenas-ssd` NFS). |
| Media storage | Local filesystem at `/gotosocial/storage` on `gotosocial-storage-ssd` (50 Gi, `truenas-ssd` NFS). |
| WASM cache | Wazero compilation cache at `/gotosocial/.cache` on `gotosocial-cache` (5 Gi, `truenas-ssd` NFS). |
| Outbound mail | Resend SMTPS (`smtp.resend.com:465`), sender `noreply@yornik.eu`, password in SOPS Secret `gotosocial-smtp`. |
| DNS and DANE | `pub.fedishark.eu` CNAME to `jump.fedishark.eu`. Daily DANE TLSA `3 1 1` at `08:33 UTC`, weekly CAA and reject-all mail records on `fedishark.eu`. |
| Edge middleware | `traefik/security-headers`, `rate-limit-gotosocial` (150 req/s, burst 300), `fail2ban-gotosocial` (15x 401-403 in 10m -> 30m ban), `traefik/no-compression`. |
| Monitoring | `ServiceMonitor/gotosocial` scrapes `:9464/metrics` in-cluster. `PrometheusRule/gotosocial-alerts` alerts if nightly backups stall. Pod logs flow through Alloy to Loki. |
| SQLite backup | `CronJob/gotosocial-sqlite-backup` (`keinos/sqlite3:3.55.0`) runs nightly at `23:35` (`Europe/Amsterdam`), writes 7 rotating `.db.gz` backups to `/gotosocial/data/backups/`. |

## How the parts connect

```mermaid
flowchart TB
  Clients(["Mastodon clients / browsers<br/>Remote ActivityPub servers"])
  subgraph Edge["Hetzner Cloud (edge)"]
    HAProxy["HAProxy (L4 :80 / :443)<br/>PROXY v2"]
  end
  Mesh{{"Tailscale mesh"}}
  subgraph Cluster["Home cluster (Talos, Intel N150)"]
    Traefik["Traefik (2 replicas)<br/>TLS termination (cert-manager DNS-01)<br/>security.txt router"]
    subgraph GtsNS["Namespace gotosocial"]
      GtsMW["Middlewares<br/>security-headers<br/>rate-limit-gotosocial<br/>fail2ban-gotosocial + no-compression"]
      Gts["GoToSocial :8080 / :9464<br/>pub.fedishark.eu<br/>1 replica, Recreate, UID 1000"]
      BackupJob["CronJob gotosocial-sqlite-backup<br/>23:35 Europe/Amsterdam<br/>same-node podAffinity"]
      SmtpSec["Secret gotosocial-smtp<br/>(SOPS / KSOPS)"]
    end
    subgraph LandingNS["Namespace fedishark"]
      Landing["nginx :80<br/>fedishark.eu + www.fedishark.eu<br/>static ConfigMap HTML"]
    end
    subgraph DNSNS["Namespace external-dns"]
      ExtDNS["external-dns<br/>CNAME -> jump.fedishark.eu"]
      Cron["CronJobs<br/>dane-updater (every 15m)<br/>caa-updater-fedishark (Sun 04:43)<br/>no-mail-fedishark (Sun 05:13)"]
    end
  end
  subgraph NAS["TrueNAS SCALE (truenas-ssd NFS)"]
    SQLite[("gotosocial-sqlite-ssd (5 Gi)<br/>/gotosocial/data/sqlite.db")]
    Media[("gotosocial-storage-ssd (50 Gi)<br/>/gotosocial/storage")]
    Cache[("gotosocial-cache (5 Gi)<br/>/gotosocial/.cache")]
  end
  Resend(["Resend SMTP<br/>smtp.resend.com:465<br/>noreply@yornik.eu"])
  CF["Cloudflare DNSSEC zone<br/>fedishark.eu"]

  Clients -->|"HTTPS :443"| HAProxy
  HAProxy -->|"PROXY v2"| Mesh
  Mesh --> Traefik
  Traefik -->|"pub.fedishark.eu"| GtsMW --> Gts
  Traefik -->|"fedishark.eu / www"| Landing
  SmtpSec -.->|"GTS_SMTP_PASSWORD"| Gts
  Gts --> SQLite
  BackupJob -.->|"Online .backup + gzip"| SQLite
  Gts --> Media
  Gts --> Cache
  Gts -->|"SMTPS :465"| Resend
  Gts -.->|"Outbound ActivityPub HTTPS"| Clients
  ExtDNS -->|"CNAME"| CF
  Cron -->|"TLSA / CAA / SPF / DMARC"| CF
```

## Why GoToSocial

GoToSocial ships as a single Go binary with an embedded SQLite driver and a built-in WebAssembly ffmpeg pipeline. It replaces the multi-service Mastodon stack (Rails web, streaming Node service, Sidekiq workers, Postgres, Redis) with 1 pod.

For a single-user instance, the pod requests 100m CPU and 512 MiB memory, with limits of 2 CPU and 2 GiB memory. On 2026-12-26, the instance held 1 local user, 7 local statuses and 2032 federated peer domains.

GoToSocial deliberately omits a full web timeline client. Users connect Mastodon-compatible apps (such as Phanpy, Elk, Tusky or Ivory) over OAuth2 and the Mastodon API. GoToSocial serves public profile pages, a Mastodon-compatible API and the admin panel at `/settings/admin/`.

## Domain layout and `fedishark.eu` landing site

The zone `fedishark.eu` serves 2 separate workloads in separate namespaces:

- `pub.fedishark.eu` runs GoToSocial in namespace `gotosocial`. It handles WebFinger (`/.well-known/webfinger`), NodeInfo (`/.well-known/nodeinfo`), ActivityPub actor endpoints (`/users/<name>`), OAuth2, client API calls and `/settings/admin/`.
- `fedishark.eu` and `www.fedishark.eu` run a stateless `nginx:1.31-alpine` Deployment in namespace `fedishark`. It mounts static HTML from `ConfigMap/fedishark-html` read-only and sets no CPU limit to prevent CFS throttling on bursty static responses.

GoToSocial sets `GTS_HOST=pub.fedishark.eu` and leaves `GTS_ACCOUNT_DOMAIN` unset. As a result, account handles use `@user@pub.fedishark.eu` rather than `@user@fedishark.eu`. `fedishark.eu` does not redirect `/.well-known/webfinger` to `pub.fedishark.eu`.

WARNING: Do not set or change `GTS_ACCOUNT_DOMAIN` or `GTS_HOST` after first boot. ActivityPub actor URIs and cryptographic key IDs embed the domain permanently, and changing it breaks federation for existing accounts.

## Edge ingress and middleware pipeline

Public HTTPS traffic enters the 2 Hetzner jump hosts through HAProxy L4 TCP (`:80` and `:443`) with PROXY protocol v2. Traffic crosses the Tailscale mesh through 2 ingress proxies to stateless Traefik, which terminates TLS using `cert-manager` DNS-01 certificates.

```mermaid
flowchart TB
  HTTP(["HTTP :80 request<br/>pub.fedishark.eu"])
  Redir["redirect-https-gotosocial<br/>301 -> HTTPS"]
  Req(["HTTPS :443 request<br/>pub.fedishark.eu"])
  subgraph Chain["IngressRoute gotosocial (websecure)"]
    SecHdr["1. traefik/security-headers<br/>HSTS + browser headers"]
    RL["2. rate-limit-gotosocial<br/>150 req/s, burst 300"]
    F2B["3. fail2ban-gotosocial<br/>15x 401-403 in 10m -> 30m ban"]
    NoComp["4. traefik/no-compression<br/>Accept-Encoding: identity"]
  end
  App["Service gotosocial:8080<br/>GTS_TRUSTED_PROXIES=10.244.0.0/16"]

  HTTP --> Redir --> Req
  Req --> SecHdr --> RL --> F2B --> NoComp --> App
```

A chain of 4 middlewares sits on `IngressRoute/gotosocial` on entrypoint `websecure`:

- `traefik/security-headers` runs first and adds HSTS and standard response security headers, including on rejected 429 and 403 responses.
- `rate-limit-gotosocial` caps traffic at 150 requests per second average with a burst of 300.
- `fail2ban-gotosocial` bans a client IP for 30 minutes after 15 HTTP 401 to 403 responses inside 10 minutes.
- `traefik/no-compression` rewrites the request header to `Accept-Encoding: identity`. Pull request #189 added this middleware on dynamic routes to disable upstream HTTP compression (BREACH mitigation).

`IngressRoute/gotosocial-web` listens on entrypoint `web` (`:80`) and permanently redirects `pub.fedishark.eu` to HTTPS with `middleware-redirect-https`. Traefik serves `/.well-known/security.txt` for both `pub.fedishark.eu` and `fedishark.eu` from the shared `security-txt` deployment in namespace `traefik`.

GoToSocial sets `GTS_TRUSTED_PROXIES=10.244.0.0/16` (the Cilium pod CIDR). Because HAProxy forwards PROXY v2 to Traefik and Traefik forwards `X-Forwarded-For` from that CIDR, GoToSocial logs real client IPv4 and IPv6 addresses. GoToSocial also enforces its own built-in rate limit (default 300 requests per 5 minutes per IP).

`fail2ban-gotosocial` attaches to the catch-all `Host(pub.fedishark.eu)` route rather than login endpoints alone. A noisy remote ActivityPub server or misconfigured client that hits 15 auth failures in 10 minutes triggers a 30-minute IP ban.

Traefik loads the `fail2ban` plugin through Yaegi at startup. If the plugin fails to load, Traefik drops the `gotosocial` router along with other `fail2ban`-protected routers, as documented in [`../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md`](../incidents/2026-12-02-traefik-fail2ban-plugin-yaegi.md) and [`../incidents/2026-12-17-traefik-fail2ban-plugin-download-cni-window.md`](../incidents/2026-12-17-traefik-fail2ban-plugin-download-cni-window.md).

## Storage, SQLite and caches

The Deployment mounts 3 `ReadWriteOnce` PVCs from the `truenas-ssd` NFS StorageClass (`ssd_pool` mirror, `sync=standard`). It uses `strategy.type: Recreate` so only 1 pod mounts them at a time.

| PVC | Size | Mount path | Purpose | Measured usage (2026-12-26) |
|---|---|---|---|---|
| `gotosocial-sqlite-ssd` | 5 Gi | `/gotosocial/data` | SQLite database (`sqlite.db`, `-wal`, `-shm`) | 177 MiB allocated (414 MiB apparent) |
| `gotosocial-storage-ssd` | 50 Gi | `/gotosocial/storage` | Local uploads and cached remote media | 613 MiB |
| `gotosocial-cache` | 5 Gi | `/gotosocial/.cache` | Wazero WebAssembly ffmpeg compilation cache | 59 MiB |

GoToSocial opens SQLite with `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=1800000` (30 minutes), `cache_size=-8192` and `_txlock=immediate`. SQLite runs on NFS rather than iSCSI (`truenas-ssd-iscsi`). During short TrueNAS pauses NFS clients stall and recover, but for long NAS maintenance or NFS changes the operator scales `deploy/gotosocial` to 0 per [`../runbooks/nas.md`](../runbooks/nas.md).

GoToSocial runs its built-in media cleanup daily at `00:00` (`TZ=Europe/Amsterdam`) and removes unreferenced remote media older than 1 week by default.

GoToSocial processes image and video attachments with an embedded WebAssembly ffmpeg binary run inside wazero. Setting `GTS_WAZERO_COMPILATION_CACHE=/gotosocial/.cache` stores compiled native code on `gotosocial-cache` so pod restarts skip recompiling WebAssembly.

All 3 GoToSocial PVCs carry `argocd.argoproj.io/sync-options: Prune=false` because `truenas-ssd` uses `reclaimPolicy: Delete`. Removing a single PVC manifest from git leaves the volume intact. Removing the `gotosocial` entry from `apps/values.yaml` still deletes all resources through the Application finalizer.

The pod runs with `automountServiceAccountToken: false`, `runAsNonRoot: true`, UID `1000`, GID `1000`, `seccompProfile: RuntimeDefault`, `allowPrivilegeEscalation: false` and `capabilities.drop: [ALL]`. `fsGroup` stays unset because all 3 NFS mount roots are `0777` and every file already belongs to UID `1000`. `readOnlyRootFilesystem` stays unset because `/gotosocial/data` does not exist in the container image layers, so containerd cannot create the mountpoint on a read-only root filesystem.

## Outbound email

GoToSocial sends account confirmation, moderation and password-reset emails over SMTPS to Resend (`smtp.resend.com:465`) using username `resend`. KSOPS decrypts `manifests/gotosocial/smtp-secret.enc.yaml` into `Secret/gotosocial-smtp` and injects key `smtp-password` as `GTS_SMTP_PASSWORD`.

The sender address uses `noreply@yornik.eu`, with `GTS_SMTP_DISCLOSE_RECIPIENTS=false`. GoToSocial sends from `yornik.eu` because `CronJob/no-mail-fedishark` publishes reject-all SPF (`v=spf1 -all`) and DMARC (`v=DMARC1; p=reject`) records on `fedishark.eu`. The `yornik.eu` zone carries Resend SPF, DKIM and DMARC records instead.

## DNS, DNSSEC and DANE TLSA

`fedishark.eu` runs on Cloudflare with DNSSEC enabled. A set of 4 automation sources manages its records from namespace `external-dns` and `manifests/gotosocial/service.yaml`:

| Record | Mechanism | Schedule / TTL | Value |
|---|---|---|---|
| `pub.fedishark.eu` CNAME | `external-dns` annotation on `Service/gotosocial` | Continuous / TTL 3600 | `jump.fedishark.eu` |
| `www.fedishark.eu` CNAME | `external-dns` annotation on `Service/fedishark` | Continuous / TTL 3600 | `jump.fedishark.eu` |
| `_443._tcp.pub.fedishark.eu` TLSA | `CronJob/dane-updater` | Every 15 min / TTL 3600 | `3 1 1 <SPKI SHA-256>` |
| `fedishark.eu` CAA | `CronJob/caa-updater-fedishark` | Sundays `04:43 UTC` / TTL 3600 | Let's Encrypt issuance + `iodef` |
| `fedishark.eu` SPF / DMARC | `CronJob/no-mail-fedishark` | Sundays `05:13 UTC` / TTL 3600 | Reject-all mail policy |

`cert-manager` rotates the ECDSA P-384 key on renewal (`rotationPolicy: Always`), and `CronJob/dane-updater` updates the `3 1 1` TLSA record within 15 minutes.

## Backups, upgrades and monitoring

`CronJob/gotosocial-sqlite-backup` runs nightly at `23:35` (`Europe/Amsterdam`), 25 minutes before the TrueNAS `00:00` ZFS snapshot and off-site Hetzner Storage Box cloudsync. It runs `keinos/sqlite3:3.55.0` as UID `1000` with `readOnlyRootFilesystem: true` and required `podAffinity` to `app: gotosocial` so WAL `-shm` locks stay on 1 node. Each run uses SQLite's online `.backup` API, validates the copy with `PRAGMA integrity_check`, compresses it with `gzip -6` and atomically replaces `/gotosocial/data/backups/sqlite-<Day>.db.gz` (7-day weekday rotation).

On-demand logical JSON exports remain available via `gotosocial admin export`. TrueNAS nightly ZFS snapshots of `ssd_pool` capture both the live database and the verified `.db.gz` backups.

Renovate tracks `superseriousbusiness/gotosocial` in `manifests/gotosocial/deployment.yaml` and `keinos/sqlite3` in `manifests/gotosocial/cronjob-sqlite-backup.yaml`. GoToSocial applies SQLite schema migrations automatically on startup; downgrading across a schema migration requires restoring a pre-upgrade database copy.

GoToSocial enables OpenTelemetry Prometheus metrics (`GTS_METRICS_ENABLED=true`, `OTEL_METRICS_PRODUCERS=prometheus`, `OTEL_METRICS_EXPORTER=prometheus`) on port `9464` (`0.0.0.0:9464/metrics`). `Service/gotosocial` exposes port `9464` for `ServiceMonitor/gotosocial` (`release: kube-prometheus-stack`), while `IngressRoute/gotosocial` routes only port `8080`, keeping `/metrics` private to the cluster.

`manifests/monitoring/prometheusrule-gotosocial.yaml` defines `GoToSocialBackupCronStale` (fires after 26 hours without a scheduled backup, with the standing 60-minute gate). Default kube-prometheus-stack rules cover failed backup Jobs (`KubeJobFailed`), scrape drops (`TargetDown`), pod health and PVC fill alerts. External Uptime Kuma polls `pub.fedishark.eu`, and Alloy ships container logs to Loki.

## Known hardening follow-ups

2 follow-up items remain for separate pull requests:

- Evaluate migrating `gotosocial-sqlite-ssd` from `truenas-ssd` NFS to `truenas-ssd-iscsi` (requires a maintenance window and data copy because PVC `storageClassName` is immutable).
- Evaluate scoping `fail2ban-gotosocial` to authentication paths and setting `automerge: false` on GoToSocial minor bumps in `renovate.json5` before `0.23.0` lands.
