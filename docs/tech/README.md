# sharkshere-gitops — technical overview

> Moved from the repository root. The root `README.md` is the short operator-facing version; this file keeps the full narrative, diagrams and inventories. Incident write-ups live in [`../incidents/`](../incidents/README.md).

GitOps control plane for the sharkshere homelab platform — a 4-node Talos Kubernetes cluster reconciling 71 ArgoCD Applications that serve 22 public HTTPS domains end-to-end, including self-hosted **GitLab CE** (with container registry on `registry.git.yornik.eu` and git-over-SSH on `:2222`), **OpenProject**, **Vaultwarden**, **Jellyfin**, **Grimmory**, a Fediverse instance and a **Matrix** homeserver on its own zone.

Traffic enters via two Hetzner edge nodes (HAProxy L4 TCP with PROXY v2 preserving real client IPs), crosses a Tailscale mesh through 2 ingress proxies (`traefik` and `traefik-2`), and terminates TLS at 2 stateless Traefik pods using certificates issued by `cert-manager` via Cloudflare DNS-01. See [`load-balancing.md`](load-balancing.md) and [`../runbooks/ingress-ha.md`](../runbooks/ingress-ha.md).

The admin interfaces do not take that path. The ArgoCD UI, Grafana, Alertmanager, ArchiSteamFarm, qBittorrent, Seerr, Sonarr, Radarr, Prowlarr, MeTube, Shelfmark, the Vaultwarden admin panel, the TrueNAS web interface, the boiler page of shelly-control, the secure-share control page, the ARTEX console and PancakeSlicer are reachable from a tailnet device only, through Tailscale Ingress proxies that terminate TLS with a `ts.net` certificate. See [Tailnet only](#tailnet-only).

This repo is one of three:

| Repo | Layer | Responsibility |
|---|---|---|
| [`jumpingsharks`](https://github.com/Yornik/jumpingsharks) | infrastructure | provisions Hetzner edge hosts + DNS/rDNS via OpenTofu |
| [`sharkshere-ansible`](https://github.com/Yornik/sharkshere-ansible) | hosts | hardens edge hosts, deploys HAProxy + Tailscale + fail2ban |
| `sharkshere-gitops` (this repo) | workloads | reconciles in-cluster apps + runtime policy via ArgoCD |

## At a glance

| Metric | Value |
|---|---|
| Nodes | 4× Intel N150 (3 control-plane + 1 worker, all schedulable), Talos Linux |
| CNI | Cilium 1.20.5 (`helm.cilium.io`, Application `cilium`): IPAM mode `kubernetes`, kube-proxy kept, Hubble Relay on. It replaced Flannel on 2026-12-16. Cilium enforces NetworkPolicy. The enforcement check passed on 2026-12-16: the probes from `default` and from a labeled `artex` pod blocked; every allowed path stayed open; Prometheus reports all targets up. See [`runbooks/cilium.md`](../runbooks/cilium.md). |
| Kubelet | `podPidsLimit: 4096` and `seccompDefault: true` on all 4 nodes. Omni manages this configuration, not this repository. The PID limit is an Omni cluster ConfigPatch (`500-233d2e40...`), originally applied on 2026-10-21 and migrated to Talos v1.14 `KubeletConfig` on 2026-12-22 alongside `KubeNodeConfig` and `KubeProxyConfig`. |
| Workload isolation | Disabled (`SecurityProfileConfig` `workloadIsolation: false`, Omni cluster ConfigPatch `500-disable-workload-isolation`, applied on 2026-12-22). Talos 1.14 `sandboxd` hides host `ext-iscsid` from `democratic-csi` (`ISCSIADM_HOST_STRATEGY: nsenter`). Temporary until `democratic-csi` is tested on `chroot`. See [`incidents/2026-12-22-talos-114-workload-isolation-iscsi.md`](../incidents/2026-12-22-talos-114-workload-isolation-iscsi.md). |
| Conntrack | `nf_conntrack_max` 1048576 on all 4 nodes, an Omni cluster config patch on `machine.sysctls` (id `500-conntrack-max-1m`), applied on 2026-12-07, live without a reboot. The kernel default was 262144; a full-range ARTEX port scan reached 90.4 percent of it and fired `NodeHighNumberConntrackEntriesUsed` for minutes. See the ARTEX runbook. |
| Memory | 128 GiB cluster total |
| Workloads | 71 ArgoCD Applications, 22 public HTTPS domains, 17 tailnet-only web interfaces, 1 tailnet-only SMB service |
| Postgres | 4 CloudNativePG Clusters (shared / OpenProject / GitLab / soiree), 3-instance HA each. See [`database.md`](database.md). |
| Matrix | Tuwunel homeserver + Heisenbridge IRC bridge on `finfra.party`, media in Hetzner S3, Cinny web client on `chat.yornik.eu`. See [`matrix.md`](matrix.md). |
| Videos | Jellyfin (`jelly.yornik.eu`), Seerr, Sonarr, Radarr, Prowlarr, FlareSolverr, qBittorrent with `gluetun`, MeTube, Recyclarr and nightly SQLite backups. See [`videos.md`](videos.md). |
| Books | Shelfmark book search (`shelfmark.hedgehog-wage.ts.net`) feeding Grimmory (`books.yornik.eu`) on dedicated MariaDB 12.3 LTS with nightly SQL dumps. See [`books.md`](books.md). |
| GoToSocial | Fediverse instance on `pub.fedishark.eu` (SQLite + local media on `truenas-ssd` NFS, Resend SMTP, DANE TLSA) plus static landing site on `fedishark.eu`. See [`gotosocial.md`](gotosocial.md). |
| Object storage | 11 buckets in Hetzner Object Storage (WAL archive + per-app backends + Matrix media + Foundry assets and backups) |
| Edge | 2 Hetzner jump hosts (Nuremberg + Helsinki) with HAProxy L4 + Tailscale. The LiveKit SFU for Matrix calls also runs on the Nuremberg host, with its own public media ports. |
| Storage backend | TrueNAS SCALE (7-disk raidz1 HDD pool + 2-disk SSD mirror) over NFS + iSCSI + SMB |
| Logs | Alloy (DaemonSet) → Loki (60-day retention, 30 GiB store) |
| Metrics | kube-prometheus-stack + Grafana with file-provider dashboards. See [`monitoring.md`](monitoring.md). |
| Secrets | SOPS + age, decrypted in-cluster by KSOPS in the ArgoCD repo-server |
| Dependency updates | Renovate. See [`renovate.md`](renovate.md). |

## Traffic + state flow

```mermaid
flowchart LR
  Internet([Internet])
  Admin([Admin device<br/>on the tailnet])
  subgraph Hetzner["Hetzner Cloud (edge)"]
    HAProxy["HAProxy (L4 TCP)<br/>:80 :443 :2222<br/>PROXY v2"]
  end
  subgraph TS["Tailscale mesh"]
    Mesh{{tailnet}}
  end
  subgraph Home["Home cluster (Talos)"]
    Traefik["Traefik (2 replicas)<br/>TLS 1.3 (cert-manager DNS-01)"]
    Apps[Workloads]
    GitlabShell["gitlab-shell<br/>(SSH)"]
    TSProxy["Tailscale Ingress proxies<br/>TLS (ts.net certificate)"]
  end
  subgraph NAS["TrueNAS SCALE"]
    HDD["SMB + NFS / Big_Pool<br/>(media via SMB; NFS bulk idle)"]
    SSD_NFS["NFS / ssd_pool<br/>(app config, sync=standard)"]
    SSD_iSCSI["iSCSI / ssd_pool<br/>(Postgres, sync=standard)"]
  end
  subgraph S3["Hetzner Object Storage"]
    WAL["cnpg-wal/<br/>(continuous WAL archive)"]
    Buckets["yornik-gitlab-* + openproject-attachments<br/>(LFS, registry, uploads, backups)"]
  end

  Internet -->|HTTPS / HTTP / SSH| HAProxy
  HAProxy -->|"PROXY v2"| Mesh
  Mesh -->|443| Traefik
  Mesh -->|22| GitlabShell
  Mesh -->|"445 (TCP relay pod)"| NAS
  Admin -->|"HTTPS over WireGuard"| Mesh
  Mesh -->|admin UIs| TSProxy
  TSProxy --> Apps
  TSProxy -->|"TrueNAS web interface<br/>(TCP relay pod)"| NAS
  Traefik --> Apps
  Apps --> HDD
  Apps --> SSD_NFS
  Apps --> SSD_iSCSI
  Apps --> Buckets
  SSD_iSCSI -.barman-cloud plugin.-> WAL
```

## Media request flow

A request for a series or a film runs through these steps. All calls between the apps stay in the `jellyfin` namespace. Only qBittorrent goes through Mullvad in this flow. MeTube also uses that tunnel, through the HTTP proxy of gluetun, outside this flow. Setup and checks are in [`../runbooks/seerr-sonarr.md`](../runbooks/seerr-sonarr.md).

```mermaid
flowchart TB
  User([Jellyfin user, web UI])
  TailUser([Tailnet device])

  subgraph NS["Namespace jellyfin"]
    Jellyfin["Jellyfin + Jellyfin Enhanced<br/>jelly.yornik.eu"]
    Seerr["Seerr<br/>requests.hedgehog-wage.ts.net"]
    Sonarr["Sonarr<br/>series, category tv"]
    Radarr["Radarr<br/>films, category movies"]
    Prowlarr["Prowlarr<br/>syncs indexers to Sonarr and Radarr"]
    Flare["FlareSolverr<br/>ClusterIP only"]
    Recyclarr["Recyclarr CronJob<br/>weekly"]
    subgraph QB["qBittorrent pod, ndots:1"]
      QBit["qBittorrent"] --- Gluetun["gluetun<br/>Mullvad WireGuard"]
    end
  end

  NAS[("TrueNAS SMB shares<br/>series/ and movies/<br/>downloads/ has .ignore")]
  PG[("Postgres shared-pg<br/>namespace shared-pg<br/>settings, history, queue")]
  Indexers([Indexers])
  Peers([BitTorrent peers])
  Trash([TRaSH Guides on GitHub])

  User -->|1. request| Jellyfin
  TailUser -->|1. request| Seerr
  Jellyfin -->|"2. API call from the server"| Seerr
  Seerr -->|3. series| Sonarr
  Seerr -->|3. film| Radarr
  Sonarr & Radarr -->|"4. search, pick the best release"| Prowlarr
  Prowlarr -->|"home address"| Indexers
  Prowlarr -.->|"challenge page"| Flare -.->|"home address"| Indexers
  Sonarr & Radarr -->|5. send torrent| QBit
  Gluetun <-->|"VPN tunnel"| Peers
  QBit -->|"6. download into downloads/"| NAS
  Sonarr & Radarr -->|"7. copy into the library"| NAS
  Sonarr & Radarr -.->|"8. scan library"| Jellyfin
  NAS -->|"read-only mount"| Jellyfin
  Seerr & Sonarr & Radarr & Prowlarr -.-> PG
  Trash -.->|"profiles, custom formats"| Recyclarr
  Recyclarr -.->|"quality profiles"| Sonarr & Radarr
```

In step 4, Sonarr and Radarr score each release with the quality profile of the title. Recyclarr syncs these profiles from the TRaSH Guides once a week:

- `Remux 2160p (Alternative)` for films and normal series.
- `[Anime] Remux-1080p` for anime.

Both profiles refuse BR-DISK, LQ groups, upscales and 3D. Details are in [`../runbooks/seerr-sonarr.md`](../runbooks/seerr-sonarr.md#recyclarr).

### Where the metadata comes from

Each app asks a different provider. TMDB and TVDB number the seasons of some series in a different way.

```mermaid
flowchart LR
  subgraph Apps["Apps in namespace jellyfin"]
    direction TB
    JE["Jellyfin Enhanced"]
    Seerr["Seerr"]
    Radarr["Radarr"]
    JFM["Jellyfin<br/>Movies library"]
    JFS["Jellyfin<br/>Shows library"]
    Sonarr["Sonarr"]
    Recyclarr["Recyclarr"]
  end

  subgraph Ext["Metadata providers"]
    direction TB
    Ratings[("Rotten Tomatoes<br/>IMDb ratings")]
    RadarrMeta[("Radarr metadata server<br/>TMDB data")]
    TMDB[("TMDB")]
    OMDb[("OMDb")]
    TVDB[("TVDB")]
    AniList[("AniList")]
    SkyHook[("Sonarr SkyHook<br/>TVDB data")]
    Trash[("TRaSH Guides<br/>GitHub")]
  end

  JE -->|"everything through Seerr"| Seerr
  Seerr -->|ratings| Ratings
  Radarr -->|"titles, release dates"| RadarrMeta
  Seerr -->|"search, seasons, posters"| TMDB
  Radarr -->|images| TMDB
  JFM -->|"1st choice"| TMDB
  JFM -->|"2nd choice"| OMDb
  JFS -->|"1st choice"| TVDB
  JFS -->|"2nd choice, fills gaps"| AniList
  JFS -->|"seasons fallback"| TMDB
  JFS -->|"fallback"| OMDb
  Sonarr -->|images| TVDB
  Sonarr -->|"seasons, episode numbers"| SkyHook
  Recyclarr -->|"quality profiles, custom formats"| Trash
```

| App | Provider | What it fetches |
|---|---|---|
| Seerr | TMDB | Search, titles, seasons, posters. It sends the TMDB id to Radarr and the TVDB id, read from TMDB, to Sonarr. |
| Seerr | Rotten Tomatoes, IMDb | Ratings on the detail page. A title without ratings returns 404, which Jellyfin Enhanced logs as a warning. |
| Jellyfin Enhanced | Seerr | Everything about requests, through the Jellyfin server. It calls no provider itself. |
| Radarr | Radarr metadata server (TMDB data), TMDB | Film titles, years and release dates; images from `image.tmdb.org`. |
| Sonarr | Sonarr SkyHook (TVDB data), TVDB | Seasons, episode numbers and air dates; images from `artworks.thetvdb.com`. |
| Jellyfin, Movies library | TMDB, then OMDb | Film metadata and images. |
| Jellyfin, Shows library | TheTVDB plugin, AniList plugin, TMDB, OMDb | Series metadata from TVDB, then AniList, then OMDb. Season metadata from TVDB, then TMDB. Episode metadata from TVDB, then AniList, TMDB and OMDb. Series and season images from TVDB, then AniList, then TMDB. TVDB comes first everywhere, so the season numbers match Sonarr and AniList only fills gaps. |
| Recyclarr | TRaSH Guides on GitHub | Quality profiles, custom formats and release group tiers. It writes them into Sonarr and Radarr, which then score the releases from Prowlarr. No title metadata. |
| Intro Skipper | none | Finds intros and credits from the audio of the local files. |

NOTE: Seerr counts seasons as TMDB does, and Sonarr counts them as TVDB does. For an anime with a long break, TMDB can list a later season as more episodes of season 1. A request for "season 1" in Seerr then monitors only TVDB season 1 in Sonarr. Monitor the other seasons in Sonarr.

NOTE: AniList has a separate entry for each anime season. It fills in series data that TVDB does not have. It does not decide the season numbers, because TVDB comes first.

WARNING: The AniList plugin searches by title for each series that has no AniList ID, also for a live-action series. It can attach the ID of an unrelated animated title, and that title's tags. On 2026-12-08 Mr. Robot showed the poster of a Korean CGI film. See [`../incidents/2026-12-08-jellyfin-anilist-matches-live-action.md`](../incidents/2026-12-08-jellyfin-anilist-matches-live-action.md). To clean a series: remove the AniList ID in Edit Metadata, empty Tags, and lock the Tags field.

NOTE: Sonarr numbers anime episodes by absolute number only when the series type is Anime. Set the Anime Series Type to Anime in the Sonarr settings of Seerr, so new anime requests get it.

## Book request flow

Books use a separate pipeline from Shelfmark (`shelfmark.hedgehog-wage.ts.net`, namespace `jellyfin`) to Grimmory (`books.yornik.eu`, namespace `grimmory`). Shelfmark searches Direct Download mirrors, IRC and Prowlarr, shares `books-downloads-ssd` with qBittorrent for book torrents, and uploads ebooks to Grimmory BookDrop over HTTP. The pipeline diagram, metadata provider diagram and MariaDB backup write-up live in [`books.md`](books.md).

## Engineering highlights

- **Per-app CloudNativePG pattern.** `shared-pg` hosts multi-tenant app DBs; OpenProject, GitLab CE and soiree each get their own dedicated 3-instance HA Cluster so a runaway migration on one doesn't touch the others. All four ship continuous WAL archive + scheduled base backup to Hetzner Object Storage via the barman-cloud plugin, and all four take their Postgres image from one ClusterImageCatalog (`manifests/cnpg-catalog`).
- **iSCSI over NFS for Postgres.** Block storage on `ssd_pool` with `sync=standard` gives real per-commit `fsync` durability — pgbench notes in `manifests/shared-pg/` document the comparison that drove the decision.
- **Valkey, not Bitnami Redis.** GitLab chart 10.0 dropped its bundled Redis subchart, and the Bitnami chart went paid in Sept 2025. The cache + queue tier runs the official Valkey chart from `valkey.io` (Linux Foundation Redis fork) with iSCSI persistence.
- **GitLab on chart 10.0 the week it released.** External CNPG + Valkey + Hetzner S3 (six dedicated `yornik-gitlab-*` buckets across **three** different Secret schemas — Rails Fog YAML for `appConfig`, docker registry `config.yml` for the registry, s3cmd INI for backup tarballs). Container registry and git-over-SSH on dedicated subdomains. Hosted repo data (gitaly on an iSCSI zvol, invisible to NAS file-level backup) is covered by the toolbox backup CronJob — 03:30 daily, `--skip db`, uploading tarballs to `yornik-gitlab-backups`; the database is already protected by CNPG barman base backups + continuous WAL archive.
- **Tailscale operator for inbound SSH.** `gitlab-shell` is exposed via `tailscale.com/expose` so HAProxy on the jump hosts reaches it over the mesh on `:22` — externally surfaced as `:2222` because the jump host's own sshd keeps `:22`.
- **Admin interfaces on the tailnet only.** Tailscale Ingresses publish the ArgoCD UI, Grafana, Alertmanager, ArchiSteamFarm, qBittorrent, Seerr, Sonarr, Radarr, Prowlarr, MeTube, the Vaultwarden admin panel, the TrueNAS web interface and the boiler page of shelly-control to tailnet devices, with Tailnet Lock signing each new proxy device. The NAS is outside the cluster, so a small nginx pod relays TCP to it. The SMB service of the NAS has its own relay pod and its own tailnet address, `nas-smb`. ArgoCD keeps 1 public path, `/api/webhook`, because GitHub cannot join the tailnet. Tailnet traffic skips Traefik, so each app's own login is the gate there. Alertmanager and the boiler page have no login, so the tailnet is their only gate — see [`../runbooks/tailnet-only-admin-uis.md`](../runbooks/tailnet-only-admin-uis.md).
- **Media request pipeline.** A request starts in the Jellyfin web UI, through the Jellyfin Enhanced plugin, or in Seerr. Seerr sends a series to Sonarr and a film to Radarr. Prowlarr holds the indexers and syncs them to both. qBittorrent downloads behind the gluetun Mullvad sidecar into `downloads/` on the series or movies share. Each `downloads/` folder has a `.ignore` file, so Jellyfin skips unfinished files. Sonarr and Radarr copy a finished download into the library and tell Jellyfin to scan. Prowlarr searches from the home address, because public indexers block VPN exit addresses. The gluetun sidecar of qBittorrent also serves an HTTP proxy for MeTube on port 8888. The proxy keeps its login as the gate: the cluster enforces NetworkPolicy since 2026-12-16 (Cilium), but no policy restricts the proxy port, so the login still carries the gate. A restart of the qBittorrent pod interrupts the downloads of MeTube for about 1 minute. The qBittorrent pod sets `ndots:1`, because gluetun's DNS answers a missing name with an empty NOERROR and the musl resolver then gave up — see [the incident](../incidents/2026-10-23-qbittorrent-dns-search-domain.md). Jellyfin Enhanced, the qBittorrent categories and the app settings live in each app's config volume, not in git — see [the runbook](../runbooks/seerr-sonarr.md).
- **DNS policy as code.** CronJobs in `external-dns` keep the records ExternalDNS does not manage: CAA (Let's Encrypt only, no wildcards; the job fails when resolvers serve anything wider), DANE TLSA, and mail records — SPF, DKIM and DMARC for `yornik.eu`, and a reject-all SPF and DMARC policy for the 4 zones that send no mail.
- **GitHub webhook + ArgoCD prune+selfHeal** means a merge to `main` reconciles within seconds — not 3-minute polling.
- **SOPS + KSOPS** for in-cluster secret decryption. `.enc.yaml` files are decrypted by the repo-server init container with an age key mounted as a Secret; no plaintext secrets at rest or in git.
- **Matrix on its own DNSSEC-signed zone.** `finfra.party` serves the stack alone: Tuwunel answers on the apex with federation on `:443` through the well-known file it serves itself, Heisenbridge runs as an appservice with its IRC media links on `media.finfra.party`, and media lives in the `tuwunel-media` bucket of Hetzner Object Storage - see [`matrix.md`](matrix.md).
- **PR-gated everything**: seven CI jobs before merge — yamllint, signed `security.txt` validation, a KSOPS version/hash guard, helm template, per-chart values rendering, and kubeconform with CRD schemas on both raw and rendered output (see [CI](#ci)).

## Repository layout

```text
apps/           app-of-apps chart producing Argo CD Applications
bootstrap/      Argo CD bootstrap manifests (cluster-zero state)
manifests/      per-app manifests and Kustomize overlays
```

## Reconciliation Model

1. Bootstrap installs Argo CD and root app.
2. Root app renders one `Application` per entry in `apps/values.yaml`.
3. Argo CD continuously enforces desired state (prune + selfHeal).
4. **GitHub webhook** → `https://argocd.fedishark.eu/api/webhook` triggers an immediate sync on every push to `main`, so ArgoCD reconciles within seconds of a merge rather than waiting for the default 3-minute polling interval.

## Application Inventory

### Local manifests

| App | Namespace | Purpose |
|-----|-----------|---------|
| `local-path-provisioner` | `local-path-storage` | node-local default storage class |
| `external-dns` | `external-dns` | DNS automation for `fedishark.eu`, `yornik.eu`, `bokings-driessen.party`, `finfra.party`, `cavecafe.party` and `sharkwedding.men`, plus CronJobs for CAA, DANE TLSA and mail records |
| `monitoring` | `monitoring` | monitoring namespace, Grafana tailnet Ingress, secrets |
| `tibber-exporter` | `monitoring` | energy metrics exporter (Tibber API), with 3 alerts on the live data and the price — see [runbook](../runbooks/tibber-exporter.md) |
| `dirigera-exporter` | `monitoring` | IKEA DIRIGERA metrics exporter: air quality, air purifier, lights, motion and batteries. Its dashboard is Home Climate, UID `dirigera-air` |
| `mazda6e-bridge` | `monitoring` | read-only Mazda 6e car metrics exporter (Mazda cloud API) — see [runbook](../runbooks/mazda6e-bridge.md) |
| `shelly-bridge` | `monitoring` | read-only Shelly relay metrics exporter for the boiler (local device API) — see [runbook](../runbooks/shelly-bridge.md) |
| `siemens-home-connect-exporter` | `monitoring` | read-only Siemens/Bosch Home Connect metrics exporter: dishwasher, coffee maker and hob state and programs (Home Connect cloud API, signed images) — see [runbook](../runbooks/siemens-home-connect-exporter.md) |
| `shelly-control` | `shelly-control` | **switches** the boiler's Shelly relay by the Tibber price from `tibber-exporter`; web page on the tailnet only (`boiler.hedgehog-wage.ts.net`), no login; `ALLOW_SWITCHING` is `"true"`, so an override switches; the rules switch only in Live mode, which needs a confirmation on the page; Live since 2026-10-26 (it starts in Shadow mode on a fresh volume); the Pi cron job is gone since 2026-10-26; dashboard ConfigMap in `monitoring`; 8 alerts on the switches, the relay, the prices, the decisions, the volume and the mode — see [runbook](../runbooks/shelly-control.md) |
| `gotosocial` | `gotosocial` | fediverse service (`pub.fedishark.eu`) — see [`gotosocial.md`](gotosocial.md) and [runbook](../runbooks/gotosocial.md) |
| `jellyfin` | `jellyfin` | media service (`jelly.yornik.eu`) — see [`videos.md`](videos.md) |
| `intel-gpu-plugin` | `kube-system` | Intel GPU device plugin DaemonSet; offers each node's iGPU as `gpu.intel.com/i915`, so a pod can use it without a hostPath mount of `/dev/dri` |
| `omni-tools` | `omni-tools` | utility services |
| `qbittorrent` | `jellyfin` | torrent workload behind a gluetun (Mullvad WireGuard) sidecar; WebUI on the tailnet only. The sidecar also runs an HTTP proxy on port 8888 for MeTube, with a login from the Secret `qbittorrent-proxy-secrets`; the Service `qbittorrent-proxy` is ClusterIP only — see [`videos.md`](videos.md) |
| `metube` | `jellyfin` | yt-dlp web UI. It has no tunnel of its own: yt-dlp sends its requests through the HTTP proxy of the gluetun sidecar in the `qbittorrent` pod, so they leave through Mullvad. Downloads go to an `emptyDir` of 20 Gi, so a restart deletes them. No login in the WebUI, which is on the tailnet only — see [`videos.md`](videos.md) |
| `seerr` | `jellyfin` | media request UI; sends series requests to Sonarr and film requests to Radarr; WebUI on the tailnet only — see [`videos.md`](videos.md) and [runbook](../runbooks/seerr-sonarr.md) |
| `sonarr` | `jellyfin` | TV series manager; hands downloads to qBittorrent; WebUI on the tailnet only — see [`videos.md`](videos.md) and [runbook](../runbooks/seerr-sonarr.md) |
| `radarr` | `jellyfin` | film manager; hands downloads to qBittorrent; WebUI on the tailnet only — see [`videos.md`](videos.md) and [runbook](../runbooks/seerr-sonarr.md) |
| `prowlarr` | `jellyfin` | indexer manager; syncs indexers to Sonarr and Radarr; no VPN, so searches leave from the home address; WebUI on the tailnet only — see [`videos.md`](videos.md) and [runbook](../runbooks/seerr-sonarr.md) |
| `recyclarr` | `jellyfin` | weekly CronJob (Monday 04:17 `Europe/Amsterdam`) that syncs the TRaSH Guides profiles `Remux 2160p (Alternative)` and `[Anime] Remux-1080p` and their custom formats into Sonarr and Radarr — see [`videos.md`](videos.md) and [runbook](../runbooks/seerr-sonarr.md#recyclarr) |
| `flaresolverr` | `jellyfin` | browser that solves the Cloudflare challenge of an indexer for Prowlarr; ClusterIP Service only, no login, no tailnet address and no public route — see [`videos.md`](videos.md) and [runbook](../runbooks/seerr-sonarr.md) |
| `shelfmark` | `jellyfin` | book search and request frontend (`shelfmark.hedgehog-wage.ts.net`, `tag:k8s`); Direct Downloads, IRC and FlareSolverr solves leave from the home address while torrents route through `qbittorrent`, sharing `books-downloads-ssd` (`/books`), and ebooks upload to Grimmory over HTTP — see [`books.md`](books.md) and [runbook](../runbooks/shelfmark.md) |
| `democratic-csi` | `democratic-csi` | CSI config bootstrap |
| `muse` | `muse` | app workload |
| `argocd-config` | `argocd` | public IngressRoute for `/api/webhook` only, tailnet Ingress for the UI and CLI, fail2ban middleware |
| `soiree` | `soiree` | shared event budget/task planner + its CNPG cluster (`bokings-driessen.party`) |
| `sharkwedding` | `sharkwedding` | wedding planner (`plan.sharkwedding.men`, Soiree) and stateless trilingual public invitation/RSVP frontend (`sharkwedding.men`, `soiree-public-invite`) backed by `soiree-pg` and enforced Cilium `NetworkPolicy` — see [runbook](../runbooks/sharkwedding.md) |
| `matrix` | `matrix` | Tuwunel homeserver + Heisenbridge IRC bridge on `finfra.party` (its own zone, DNSSEC-signed); RocksDB on the ssd iSCSI class, media in the Hetzner `tuwunel-media` bucket, nightly online backup — see [matrix.md](matrix.md) and [runbook](../runbooks/tuwunel.md) |
| `foundry` | `foundry` | Foundry VTT virtual tabletop (`cavecafe.party`, its own zone); felddy image installs the licensed distribution, worlds in LevelDB on the ssd iSCSI class, assets from the Hetzner `yornik-foundry-assets` bucket, nightly tarball backup to `yornik-foundry-backups` — see [runbook](../runbooks/foundryvtt.md) |
| `livekit` | `livekit` | MatrixRTC token service `lk-jwt-service` and the host `rtc.finfra.party`; the SFU itself runs on the jump host `jump-eu-central` under Ansible, signalling reaches it through a Tailscale egress Service. See [matrix.md](matrix.md) and [runbook](../runbooks/livekit.md) |
| `cinny` | `cinny` | Matrix web client on `chat.yornik.eu`, locked to `finfra.party`; stateless non-root nginx serving the static build and its bundled Element Call widget — see [matrix.md](matrix.md) and [runbook](../runbooks/cinny.md) |
| `vaultwarden` | `vaultwarden` | password manager (`passwords.yornik.eu`); admin panel on the tailnet only |
| `vikunja` | `vikunja` | task management (`todo.yornik.eu`) |
| `asf` | `asf` | ArchiSteamFarm; IPC interface on the tailnet only |
| `fedishark` | `fedishark` | public landing site (`fedishark.eu`, `www.fedishark.eu`) — see [`gotosocial.md`](gotosocial.md) |
| `yornik` | `yornik` | professional site (`yornik.eu`) |
| `privatebin` | `privatebin` | secure paste service (`secrets.yornik.eu`) |
| `secure-file-share` | `secure-file-share` | zero-knowledge file sharing (`secure-share.yornik.eu`) — see [runbook](../runbooks/secure-file-share.md) |
| `artex` | `artex` | autonomous penetration testing, tailnet only (`artex.hedgehog-wage.ts.net`), database on shared-pg — see [runbook](../runbooks/artex.md) |
| `pancakeslicer` | `pancakeslicer` | OrcaSlicer-engine web slicer for the Troodon 2.0 printer, tailnet only (`pancakeslicer.hedgehog-wage.ts.net`); pushes G-code through the Moonraker egress Service `troodon-moonraker` — see [runbook](../runbooks/pancakeslicer.md) |
| `grimmory` | `grimmory` | self-hosted digital library for ebooks, comics and audiobooks (`books.yornik.eu`) with dedicated MariaDB 12.3 LTS on `truenas-ssd-iscsi` and nightly SQL dump to `truenas-ssd` — see [`books.md`](books.md) and [runbook](../runbooks/grimmory.md) |
| `traefik-config` | `traefik` | shared edge middleware, TLS 1.3 `TLSOption` and `security.txt` |
| `cert-manager-config` | `cert-manager` | `ClusterIssuer/letsencrypt-prod` (Cloudflare DNS-01) and SOPS Cloudflare API credentials |
| `tailscale` | `tailscale` | cluster-side Tailscale resources, including `ProxyClass/traefik-ingress` anti-affinity for dual ingress proxies |
| `backup-prune` | `backup-prune` | thins old backups in object storage by age (GitLab tarballs, Omni etcd snapshots) |
| `truenas-monitoring` | `monitoring` | TrueNAS metrics (Graphite exporter) and a syslog NodePort (`alloy-syslog`) that feeds Alloy |
| `truenas-ui` | `truenas-ui` | TCP relay pod and tailnet Ingress for the TrueNAS web interface (`nas.hedgehog-wage.ts.net`) — see [runbook](../runbooks/truenas-ui.md) |
| `truenas-smb` | `truenas-smb` | TCP relay pod and tailnet Service for the TrueNAS SMB service (`nas-smb.hedgehog-wage.ts.net`, port 445) — see [runbook](../runbooks/truenas-smb.md) |
| `cnpg-catalog` | `cnpg-system` | the ClusterImageCatalog `postgresql-system-trixie` of the CNPG project, pinned to a commit; each CNPG Cluster names only its major (`imageCatalogRef`) and takes its Postgres image from it; Renovate moves the pin once a week |
| `shared-pg` | `shared-pg` | multi-tenant CNPG Postgres Cluster (3-instance HA, WAL archive to Hetzner OS) — hosts app databases that don't need their own dedicated cluster; app roles are managed roles in `cluster.yaml`, their databases are `Database` resources in `databases.yaml` (Prowlarr, Radarr, Sonarr, Seerr) |
| `openproject-pg` | `openproject` | dedicated CNPG Postgres Cluster for OpenProject (3-instance HA, WAL archive to Hetzner OS) |
| `gitlab-pg` | `gitlab` | GitLab CE supporting resources — CNPG `gitlab-pg` Cluster (3-instance HA, 20Gi data + 10Gi WAL, WAL archive to Hetzner OS), IngressRoutes for `git.yornik.eu` + `registry.git.yornik.eu`, Tailscale-exposed `gitlab-shell` Service for SSH on `:2222`, and the SOPS Secrets the chart consumes (S3 buckets, registry storage, SMTP, initial root password) |

### Helm apps

| App | Namespace | Chart |
|-----|-----------|-------|
| `smb-csi-driver` | `kube-system` | `csi-driver-smb` |
| `metrics-server` | `kube-system` | `metrics-server` |
| `cilium` | `kube-system` | `cilium` |
| `kube-prometheus-stack` | `monitoring` | `kube-prometheus-stack` |
| `loki` | `monitoring` | `loki` |
| `alloy` | `monitoring` | `alloy` |
| `democratic-csi-nfs` | `democratic-csi` | `democratic-csi` |
| `democratic-csi-nfs-ssd` | `democratic-csi` | `democratic-csi` |
| `democratic-csi-iscsi` | `democratic-csi` | `democratic-csi` |
| `democratic-csi-iscsi-ssd` | `democratic-csi` | `democratic-csi` |
| `traefik` | `traefik` | `traefik` |
| `tailscale-operator` | `tailscale` | `tailscale-operator` |
| `cnpg-operator` | `cnpg-system` | `cloudnative-pg` |
| `cnpg-plugin-barman-cloud` | `cnpg-system` | `plugin-barman-cloud` |
| `cert-manager` | `cert-manager` | `cert-manager` |
| `openproject` | `openproject` | `openproject` |
| `gitlab-valkey` | `gitlab` | `valkey` (official `valkey/valkey` from `valkey.io`) |
| `gitlab` | `gitlab` | `gitlab` (CE, chart 10.x) |
| `gitlab-runner` | `gitlab` | `gitlab-runner` (kubernetes executor) |

## Storage classes

| StorageClass | Protocol | Backing pool | Notes |
|--------------|----------|--------------|-------|
| `truenas-nfs` (default) | NFS | `Big_Pool` raidz1 (7× HDD) | Cluster default but currently unused — all app state migrated to `truenas-ssd`; reserved for future bulk/sequential HDD volumes |
| `truenas-ssd` | NFS | `ssd_pool` mirror (2× Samsung 870 EVO 1 TB) | App PVCs — config, attachments, small state (dataset `sync=standard`) |
| `truenas-ssd-iscsi` | iSCSI | `ssd_pool` mirror | CNPG Postgres Clusters — ext4 on zvol with `sync=standard` for real per-commit durability |
| `truenas-iscsi` | iSCSI | `Big_Pool` | Block storage (HDD-backed, rarely used) |
| `smb` | SMB | `Big_Pool/Share` | Jellyfin media read-only |
| `smb-rw` | SMB | `Big_Pool/Share` | qBittorrent downloads read-write into `downloads/` on the series and movies shares; Sonarr and Radarr copy into the library on the same share, because SMB has no hardlinks |
| `local-path` | hostPath | Node-local | Jellyfin config (node-pinned) |
| `emptyDir` (no class) | Node disk | Node-local | MeTube downloads, limit 20 Gi. The kubelet evicts the pod at 22 Gi of ephemeral storage. A restart, a drain or an image bump deletes the files. The owner moves finished files to the NAS by hand |

## Public surface

| Domain | Service |
|---|---|
| `yornik.eu` | professional site |
| `fedishark.eu` | landing site |
| `pub.fedishark.eu` | GoToSocial (Fediverse) — see [`gotosocial.md`](gotosocial.md) and [the runbook](../runbooks/gotosocial.md). |
| `argocd.fedishark.eu` | ArgoCD webhook receiver only (`/api/webhook`) |
| `omni.fedishark.eu` | omni-tools |
| `jelly.yornik.eu` | Jellyfin |
| `books.yornik.eu` | Grimmory — digital library for ebooks, comics and audiobooks (Web reader, OPDS, Kobo/KOReader sync, Send to Kindle via Resend). See [the runbook](../runbooks/grimmory.md). |
| `passwords.yornik.eu` | Vaultwarden (the vault; not `/admin`) |
| `todo.yornik.eu` | Vikunja |
| `secrets.yornik.eu` | PrivateBin |
| `secure-share.yornik.eu` | secure-file-share — zero-knowledge file sharing. The browser encrypts; Postgres holds ciphertext chunks. See [the runbook](../runbooks/secure-file-share.md). |
| `plan.yornik.eu` | OpenProject |
| `git.yornik.eu` | GitLab CE (web + git over HTTPS + git over SSH on `:2222`) |
| `registry.git.yornik.eu` | GitLab Container Registry |
| `bokings-driessen.party` | soiree — event planner. Served from the **apex**, so its A/AAAA records point straight at the jump hosts rather than using the `target:` CNAME the subdomains take; `www.` redirects to it. Deliberately not indexed: `SOIREE_ALLOW_INDEXING` is off, so the app disallows in `robots.txt` and sends `X-Robots-Tag: noindex` on every response. |
| `finfra.party` | matrix — Tuwunel homeserver answering on the **apex** of its own DNSSEC-signed zone: client API, federation (over `:443`, via the well-known file tuwunel serves itself) and discovery. User IDs are `@user:finfra.party`. Registration is token-gated; nightly online RocksDB backup. See [matrix.md](matrix.md). |
| `media.finfra.party` | matrix — the IRC media links of Heisenbridge. A Traefik rewrite maps the public `/m/<media_id>/<checksum>/<filename>` path onto the bridge's own route; the checksum is an HMAC, so URLs cannot be enumerated. |
| `rtc.finfra.party` | livekit - MatrixRTC (Element Call) for the Matrix homeserver. `/sfu/get` and the other token paths go to `lk-jwt-service`; `/rtc` goes to the SFU on the jump host `jump-eu-central` through a Tailscale egress Service. The media does not use this host: it goes straight to the jump host on UDP 7882 and TCP 7881. See [matrix.md](matrix.md) and the [runbook](../runbooks/livekit.md). |
| `chat.yornik.eu` | cinny — Matrix web client locked to `finfra.party` (`allowCustomHomeservers: false`). Stateless non-root nginx serving the SPA and its bundled same-origin Element Call widget (`/public/element-call/index.html`) with `X-Frame-Options: SAMEORIGIN`. See [matrix.md](matrix.md) and the [runbook](../runbooks/cinny.md). |
| `cavecafe.party` | foundry — Foundry VTT virtual tabletop. Served from the **apex** of its own zone with A/AAAA records straight at the jump hosts; no `www.`. Worlds stay on the ssd iSCSI class; assets serve from the Hetzner bucket so they do not cross the home uplink; a nightly CronJob tars the data volume to a private bucket. See [the runbook](../runbooks/foundryvtt.md). |
| `sharkwedding.men` | sharkwedding (`soiree-public-invite`) — stateless trilingual (`en`/`nl`/`id`) public wedding invitation and email-OTP RSVP frontend. Served from the **apex** with direct A/AAAA records; talks only to `soiree:8081` over ClusterIP and Resend HTTPS under enforced Cilium `NetworkPolicy`. See [the runbook](../runbooks/sharkwedding.md). |
| `plan.sharkwedding.men` | sharkwedding (`soiree`) — private wedding planner for organisers (budget, Kanban tasks, vendors, guest/invitation management), backed by database `sharkwedding` on `soiree-pg`. Direct A/AAAA records for DANE TLSA parity; `SOIREE_ALLOW_INDEXING` is off. See [the runbook](../runbooks/sharkwedding.md). |

### Tailnet only

These are reachable from a tailnet device only, through Tailscale proxy devices.
See [`../runbooks/tailnet-only-admin-uis.md`](../runbooks/tailnet-only-admin-uis.md).

| Address | Service |
|---|---|
| `argocd.hedgehog-wage.ts.net` | ArgoCD UI and CLI |
| `grafana.hedgehog-wage.ts.net` | Grafana |
| `alertmanager.hedgehog-wage.ts.net` | Alertmanager; the alert e-mail links to it |
| `asf.hedgehog-wage.ts.net` | ArchiSteamFarm |
| `qbittorrent.hedgehog-wage.ts.net` | qBittorrent |
| `requests.hedgehog-wage.ts.net` | Seerr |
| `sonarr.hedgehog-wage.ts.net` | Sonarr |
| `radarr.hedgehog-wage.ts.net` | Radarr |
| `metube.hedgehog-wage.ts.net` | MeTube; no login, the tailnet is the only gate |
| `prowlarr.hedgehog-wage.ts.net` | Prowlarr |
| `shelfmark.hedgehog-wage.ts.net` | Shelfmark, book search and request frontend; `tag:k8s` policy grant is the only gate until a local admin is enabled under **Settings** — see [`../runbooks/shelfmark.md`](../runbooks/shelfmark.md) |
| `vaultwarden-admin.hedgehog-wage.ts.net` | Vaultwarden admin panel |
| `nas.hedgehog-wage.ts.net` | TrueNAS web interface, through a TCP relay pod; see [`../runbooks/truenas-ui.md`](../runbooks/truenas-ui.md) |
| `nas-smb.hedgehog-wage.ts.net` | TrueNAS SMB service on port 445, through a TCP relay pod; see [`../runbooks/truenas-smb.md`](../runbooks/truenas-smb.md) |
| `boiler.hedgehog-wage.ts.net` | shelly-control, the page that sets the rules that switch the boiler. No login: the tailnet policy grant for `tag:boiler` is the only gate. See [`../runbooks/shelly-control.md`](../runbooks/shelly-control.md) |
| `secure-share-control.hedgehog-wage.ts.net` | secure-file-share control, the share-deletion door of the file share — see [`../runbooks/secure-file-share.md`](../runbooks/secure-file-share.md) |
| `artex.hedgehog-wage.ts.net` | ARTEX console; the first visit claims the instance with the setup token — see [`../runbooks/artex.md`](../runbooks/artex.md) |
| `pancakeslicer.hedgehog-wage.ts.net` | PancakeSlicer, the web slicer for the Troodon 2.0; no login, the tailnet policy grant for `tag:pancakeslicer` is the only gate — see [`../runbooks/pancakeslicer.md`](../runbooks/pancakeslicer.md) |

ExternalDNS manages all subdomains for `fedishark.eu`, `yornik.eu`, `bokings-driessen.party`, `finfra.party`, `cavecafe.party` and `sharkwedding.men` — the last 4 are zones of their own, so each needs its own `--domain-filter` and a Cloudflare token that reaches it. Apex records are managed via dummy Services in `manifests/external-dns/dns-records.yaml`, pointing directly at the jump host IPs (Cloudflare CNAME flattening conflicts with DANE TLSA, which is selectively applied where it provides practical value).

ExternalDNS runs with `--policy=upsert-only`. It creates and updates records. It does not delete a record. To remove a hostname:

CAUTION: Do not delete the record in Cloudflare before ArgoCD removes the annotation. ExternalDNS creates the record again on its next run.

1. Remove the hostname annotation.
2. Merge the change.
3. Wait for ArgoCD to sync.
4. Delete the record in Cloudflare.
5. Delete each owner TXT record for that hostname. The prefix is `reg-%{record_type}-`, so there is 1 for each record type, for example `reg-cname-<host>` or `reg-a-<host>`.

## Bootstrap

Prerequisite: `kubectl` context with cluster access.

```sh
kubectl apply -f bootstrap/argocd-namespace.yaml
kubectl apply --server-side --force-conflicts -k bootstrap/argocd/
sops -d bootstrap/argocd-secret.enc.yaml | kubectl apply -f -
kubectl apply -f bootstrap/argocd-project.yaml
kubectl apply -f bootstrap/root-app.yaml
```


## Secrets

Secrets are encrypted with SOPS (`*.enc.yaml`) and decrypted during sync via KSOPS. The age private key is mounted into the ArgoCD repo-server init container; nothing plaintext lives in git.

## CI

PR checks (run on every PR to `main`, seven parallel jobs in `.github/workflows/validate.yaml`):

1. YAML lint (`yamllint` over `manifests/` + `bootstrap/`)
2. Signed `security.txt` validation (`.github/scripts/validate-security-txt.sh`)
3. KSOPS pinned-hash guard — embedded `KSOPS_SHA256` must match the upstream release `checksums.txt`, so a Renovate version bump can't merge with a stale hash
4. Helm template of the app-of-apps chart (`helm template apps/`)
5. Per-chart values rendering (`.github/scripts/validate-helm-values.sh`) — every upstream chart at its pinned version with the exact inline values ArgoCD will pass, catching chart/values schema breaks
6. Kubeconform with CRD schemas (datree CRDs-catalog) on raw manifests, bootstrap manifests, and the built `bootstrap/argocd/` kustomize overlay
7. Kubeconform on rendered Helm output

Average run: ~20 seconds.

2 more workflows exist. Neither gates a merge:

- `claude-review.yml` posts an advisory review on a pull request, using the checklists in `REVIEW.md`. It is off: it runs only when the repository variable `CLAUDE_REVIEW` is `on`.
- `cleanup-merged-branches.yml` is run by hand. It deletes remote branches that no open pull request uses.

## Dependency updates

Renovate is enabled. Patch updates and docker minor updates merge themselves; they carry the `automerge` label. A person merges each bump of the shelly-control image, because it switches the boiler, and each patch or minor bump of Sonarr, Radarr, Prowlarr, Seerr, qBittorrent, Foundry VTT and Grimmory, whose startup can migrate schema or world data. Every Helm chart bump waits for a person, whatever its size, and so does every major bump. A bump of any image under `bootstrap/` waits for a person too, because ArgoCD does not manage that directory. Renovate labels it `manual-apply` and puts the apply command in the pull request body. A KSOPS bump also needs an updated `KSOPS_SHA256`. The Postgres images come from the CNPG image catalog in `manifests/cnpg-catalog`; Renovate moves its pin once a week, and a person merges it. A Postgres major is never a Renovate bump.

The full explanation, with a diagram of the path from a release to the cluster and a table of each rule, is in [`renovate.md`](renovate.md). See also `renovate.json5` and `docs/incidents/2026-10-26-bootstrap-bump-without-apply-note.md`.

## Homelab constraints

Known single points of failure:

- Single residential power feed
- Single residential internet uplink
- Shared NAS-backed storage dependency for part of the stateful workload set. This one has caused an outage: a TrueNAS update on 2026-10-12 turned Postgres volumes read-only and took OpenProject down for about 5 hours. 2 more volumes went read-only the next day, without an outage. See [`../incidents/2026-10-12-truenas-update-readonly-pv-remount.md`](../incidents/2026-10-12-truenas-update-readonly-pv-remount.md).

A UPS on the cluster, NAS, and home router doesn't actually solve the power-outage failure mode — when neighborhood power drops, the ISP's street-cabinet equipment (DSLAM / GPON / DOCSIS amplifier) typically loses power within minutes too. Local battery backup keeps the cluster *running* but with no upstream connectivity, which serves nobody. Real mitigation needs a second independent uplink (LTE/5G failover with its own battery), and at that point dual power becomes the smaller problem.

These are intentional tradeoffs for a homelab budget/complexity envelope. Full mitigation (dual power path, genuinely independent dual WAN with edge failover, fully independent replicated storage domains) is feasible but currently disproportionate in cost and operational overhead for this environment.
