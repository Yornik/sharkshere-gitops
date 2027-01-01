# Video stack

This file describes the video request, download, quality sync, playback, transcode and backup stack in namespace `jellyfin`. It covers Jellyfin, Seerr, Sonarr, Radarr, Prowlarr, FlareSolverr, qBittorrent with `gluetun`, MeTube, Recyclarr and `jellyfin-backup`. Shelfmark shares this namespace and some download tools, and it is documented in [`books.md`](books.md). Live cluster facts were read on 2027-01-01.

## Documents

| Document | Read it when |
|---|---|
| [`../styleguide.md`](../styleguide.md) | You write or edit documents and manifest comments. |
| [`README.md`](README.md) | You need the storage classes, the traffic flow or the application inventory. |
| [`books.md`](books.md) | You check Shelfmark, Grimmory or the shared `books-downloads-ssd` volume. |
| [`database.md`](database.md) | You inspect `shared-pg` operations or follow the Jellyfin restore steps. |
| [`load-balancing.md`](load-balancing.md) | You trace public ingress, `cert-manager` renewals or DANE TLSA updates. |
| [`monitoring.md`](monitoring.md) | You check alert coverage and gaps. |
| [`renovate.md`](renovate.md) | You check Renovate rules for image bumps. |
| [`../runbooks/seerr-sonarr.md`](../runbooks/seerr-sonarr.md) | You wire up, operate or troubleshoot Seerr, Sonarr, Radarr, Prowlarr, FlareSolverr or Recyclarr. |
| [`../runbooks/tailnet-only-admin-uis.md`](../runbooks/tailnet-only-admin-uis.md) | You check tailnet Ingress access and proxy behaviour. |
| [`../runbooks/nas.md`](../runbooks/nas.md) | You plan a TrueNAS restart or repair a read-only volume. |
| [`../incidents/2026-12-17-gluetun-firewall-cilium-pod-addressing.md`](../incidents/2026-12-17-gluetun-firewall-cilium-pod-addressing.md) | Port 8080 or 8888 stops answering in the `qbittorrent` pod. |
| [`../incidents/2026-12-08-jellyfin-anilist-matches-live-action.md`](../incidents/2026-12-08-jellyfin-anilist-matches-live-action.md) | A live-action series shows anime posters or metadata. |
| [`../incidents/2026-11-29-recyclarr-9-removed-sync-config.md`](../incidents/2026-11-29-recyclarr-9-removed-sync-config.md) | The Recyclarr CronJob fails to read its config. |
| [`../incidents/2026-11-29-qbittorrent-started-before-vpn.md`](../incidents/2026-11-29-qbittorrent-started-before-vpn.md) | qBittorrent has 0 DHT nodes after a restart. |
| [`../incidents/2026-11-01-jellyfin-health-probe-timeout.md`](../incidents/2026-11-01-jellyfin-health-probe-timeout.md) | Jellyfin returns "no available server" during a library scan. |
| [`../incidents/2026-10-23-qbittorrent-dns-search-domain.md`](../incidents/2026-10-23-qbittorrent-dns-search-domain.md) | Magnets stay stuck at "downloading metadata". |
| [`../incidents/2026-09-29-qbittorrent-middleware-order.md`](../incidents/2026-09-29-qbittorrent-middleware-order.md) | You check the earlier public qBittorrent middleware issue. |

## At a glance

| Item | Value |
|---|---|
| Namespace | `jellyfin` (also hosts `shelfmark`; see [`books.md`](books.md)). |
| Public UI | Jellyfin (`jellyfin/jellyfin:12.4`) at `https://jelly.yornik.eu`. |
| Tailnet UIs | Seerr (`requests.hedgehog-wage.ts.net`), Sonarr, Radarr, Prowlarr, qBittorrent and MeTube on `*.hedgehog-wage.ts.net`. |
| Internal-only app | FlareSolverr (`http://flaresolverr:8191`), ClusterIP only. |
| Databases | Seerr, Sonarr, Radarr and Prowlarr use `shared-pg`. Jellyfin uses SQLite on `local-path` (`jellyfin-config`). |
| VPN egress | `gluetun` (`qmcgaw/gluetun:v3.41.4`, Mullvad WireGuard, Netherlands) inside the `qbittorrent` pod. MeTube uses its HTTP proxy on port 8888. |
| Direct egress | Prowlarr and FlareSolverr leave from the home address because indexers block VPN exits and bind Cloudflare challenges to the IP. |
| Transcoding | Intel QSV via `/dev/dri/renderD128` and `gpu.intel.com/i915: "1"` (`manifests/intel-gpu-plugin/`). |
| Quality sync | CronJob `recyclarr` (`9.4.0`), weekly on Monday at 04:17 `Europe/Amsterdam`. |
| Backup | CronJob `jellyfin-backup` (`keinos/sqlite3:3.55.0`), nightly at 23:00 `Europe/Amsterdam` to `jellyfin-backup-ssd` (7 weekday folders). |
| DNS, TLS and DANE | `jelly.yornik.eu` CNAME to `jump.fedishark.eu`; `cert-manager` ECDSA P-384 `Certificate`; `dane-updater` every 15 minutes. |
| Upgrades | Renovate automerges MeTube patches and minors. A person merges Jellyfin majors and all patch or minor bumps for Sonarr, Radarr, Prowlarr, Seerr and qBittorrent. |

## Video request and playback pipeline

The diagram shows how user requests, automated downloads, manual downloads, quality syncs and playback connect inside namespace `jellyfin`.

```mermaid
flowchart TB
  Public([Public client])
  Tailnet([Tailnet device])
  Traefik["Traefik (2 replicas)<br/>TLS 1.3 + cert-manager"]

  subgraph NS["Namespace jellyfin"]
    direction TB
    JF["Jellyfin :8096<br/>Jellyfin Enhanced"]
    SE["Seerr :5055<br/>tailnet UI"]
    SO["Sonarr :8989<br/>tailnet UI"]
    RA["Radarr :7878<br/>tailnet UI"]
    RC["Recyclarr CronJob<br/>Mon 04:17"]
    PR["Prowlarr :9696<br/>tailnet UI"]
    FS["FlareSolverr :8191<br/>ClusterIP only"]
    QB["qBittorrent :8080<br/>gluetun proxy :8888<br/>tailnet UI"]
    MT["MeTube :8081<br/>emptyDir 20 Gi<br/>tailnet UI"]
    JB["jellyfin-backup<br/>nightly 23:00"]
  end

  LP[("jellyfin-config<br/>local-path 10 Gi")]
  BK[("jellyfin-backup-ssd<br/>truenas-ssd 5 Gi")]
  SMB[("TrueNAS SMB<br/>series/ + movies/")]
  PG[("shared-pg :5432")]
  Home([Home IP address])
  VPN([Mullvad WireGuard])

  Public -->|"jelly.yornik.eu"| Traefik --> JF
  Tailnet -->|"request"| SE

  JF <-->|"API"| SE
  SE --> SO & RA
  RC -->|"TRaSH sync"| SO & RA
  SO & RA <-->|"sync + search"| PR
  PR --> FS
  SO & RA --> QB
  MT -->|"proxy :8888"| QB

  PR & FS --> Home
  QB -->|"torrents :27834"| VPN

  JF --> LP
  JF -.->|"RO"| SMB
  SO & RA & QB -->|"RW"| SMB
  JB --> LP & BK
  SE & SO & RA & PR -.-> PG
```

NOTE: `shelfmark` also runs in namespace `jellyfin` and uses `prowlarr`, `flaresolverr` and `qbittorrent`. See [`books.md`](books.md) for the book pipeline.

## Components and exposure

Every Deployment in the video stack runs with 1 replica and `strategy: Recreate` (except FlareSolverr, which has no volume and uses the default rolling update).

| Workload | Image | Service and port | Exposure | Notes |
|---|---|---|---|---|
| `deploy/jellyfin` | `jellyfin/jellyfin:12.4` | `jellyfin:8096` | Public `https://jelly.yornik.eu` | `IngressRoute/jellyfin`; `privileged: false`; QSV iGPU. |
| `deploy/seerr` | `ghcr.io/seerr-team/seerr:v3.5.2` | `seerr:5055` | Tailnet `https://requests.hedgehog-wage.ts.net` | UID 1000; `shareProcessNamespace: true`; `shared-pg`. |
| `deploy/sonarr` | `lscr.io/linuxserver/sonarr:4.0.20.3014-ls329` | `sonarr:8989` | Tailnet `https://sonarr.hedgehog-wage.ts.net` | PUID/PGID 1000; `SONARR__AUTH__REQUIRED=Enabled`; `shared-pg`. |
| `deploy/radarr` | `lscr.io/linuxserver/radarr:7.1.2.11103-ls333` | `radarr:7878` | Tailnet `https://radarr.hedgehog-wage.ts.net` | PUID/PGID 1000; `RADARR__AUTH__REQUIRED=Enabled`; `shared-pg`. |
| `deploy/prowlarr` | `lscr.io/linuxserver/prowlarr:3.2.1.5871-ls175` | `prowlarr:9696` | Tailnet `https://prowlarr.hedgehog-wage.ts.net` | PUID/PGID 1000; `PROWLARR__AUTH__REQUIRED=Enabled`; `shared-pg`. |
| `deploy/flaresolverr` | `ghcr.io/flaresolverr/flaresolverr:v3.5.2` | `flaresolverr:8191` | ClusterIP only | No SA token; no CPU limit; 2 Gi memory limit. |
| `deploy/qbittorrent` | `lscr.io/linuxserver/qbittorrent:5.3.2_v2.1.3-ls497` | `qbittorrent:8080,27834`, `qbittorrent-proxy:8888` | Tailnet `https://qbittorrent.hedgehog-wage.ts.net` | Native `gluetun:v3.41.4` sidecar; `ndots:1`. |
| `deploy/metube` | `ghcr.io/alexta69/metube:2026.12.25` | `metube:8081` | Tailnet `https://metube.hedgehog-wage.ts.net` | No UI login; no SA token; `emptyDir` 20 Gi. |
| `cronjob/recyclarr` | `ghcr.io/recyclarr/recyclarr:9.4.0` | None | Internal CronJob | UID 1000; `04:17` Mondays (`Europe/Amsterdam`). |
| `cronjob/jellyfin-backup` | `keinos/sqlite3:3.55.0` | None | Internal CronJob | UID 0 (reads WAL files); `23:00` daily (`Europe/Amsterdam`). |

NOTE: Do not set `SONARR__AUTH__METHOD`, `RADARR__AUTH__METHOD` or `PROWLARR__AUTH__METHOD` in the Deployment manifests. A forced `Forms` value blocks first-user creation on a new volume.

## Network paths and VPN isolation

Traffic leaves the cluster through 2 paths depending on the workload:

- **Home address:** Prowlarr and FlareSolverr have no VPN sidecar. Public indexers block Mullvad exit addresses, and Cloudflare binds each solved challenge to the address that solved it.
- **Mullvad WireGuard (`gluetun`):** `qbittorrent` runs `qmcgaw/gluetun:v3.41.4` as a native sidecar (`initContainers` with `restartPolicy: Always`). The kubelet starts qBittorrent only after the `gluetun` startup probe on `127.0.0.1:9999` passes. On shutdown, `gluetun` stops after qBittorrent so resume data writes cleanly.

Key `qbittorrent` and `gluetun` settings:

- `dnsConfig.options` sets `ndots:1`. Without it, `gluetun`'s empty `NOERROR` reply stops musl resolution on names with fewer than 5 dots and leaves DHT at 0 nodes.
- `FIREWALL_VPN_INPUT_PORTS` is `27834`, matching `Session\Port` written by the `patch-config` init container and the `qbittorrent` Service port.
- `FIREWALL_INPUT_PORTS` is `8080,8888`. Cilium assigns pods a `/32` address, so `gluetun`'s subnet auto-detection no longer opens port 8080 by side effect.
- `FIREWALL_OUTBOUND_SUBNETS` allows `10.0.0.0/8,192.168.0.0/16` so cluster and LAN traffic bypass the tunnel.
- `HTTPPROXY` is `on` with `HTTPPROXY_STEALTH: "on"` and credentials from `Secret/qbittorrent-proxy-secrets`.
- `Service/qbittorrent-proxy` exposes port `8888` as ClusterIP only. MeTube sets `YTDL_OPTIONS` to route `yt-dlp` requests through this proxy.

CAUTION: Cilium enforces `NetworkPolicy` cluster-wide, but namespace `jellyfin` currently has 0 `NetworkPolicy` objects. Proxy authentication is the only gate on `qbittorrent-proxy:8888`.

### Public ingress for Jellyfin

`IngressRoute/jellyfin` defines 2 rules on `websecure` using TLS Secret `jellyfin-tls`:

- Priority `10` matches `/Users/AuthenticateByName`, `/Users/AuthenticateWithQuickConnect` and `/QuickConnect` with middlewares `fail2ban`, `security-headers` and `no-compression`.
- Priority `1` matches all other requests for `jelly.yornik.eu` with `security-headers` and `no-compression`.

`Certificate/jellyfin-tls` uses `ClusterIssuer/letsencrypt-prod` (Cloudflare DNS-01) with an ECDSA P-384 key and `rotationPolicy: Always`. `Service/jellyfin` publishes `jelly.yornik.eu` as a CNAME to `jump.fedishark.eu` via ExternalDNS. The `dane-updater` CronJob in namespace `external-dns` runs every 15 minutes and updates `_443._tcp.jelly.yornik.eu` when the SPKI SHA-256 hash changes.

### Tailnet-only UIs

Seerr, Sonarr, Radarr, Prowlarr, qBittorrent and MeTube use `ingressClassName: tailscale` with annotation `tailscale.com/http-redirect: "true"`. None of them pass through HAProxy or Traefik.

- Sonarr, Radarr and Prowlarr set `*_AUTH__REQUIRED=Enabled`. Tailscale proxy pods connect from pod addresses, which those apps otherwise treat as local.
- MeTube has no application login. The tailnet is its only access gate.
- `patch-config` in `qbittorrent` sets `WebUI\ReverseProxySupportEnabled=true`, trusts `10.244.0.0/16` and disables CSRF protection so proxy form uploads work.

## Quality profiles and plugins

### Recyclarr

CronJob `recyclarr` runs `recyclarr sync` once a week on Monday at 04:17 `Europe/Amsterdam`. `RECYCLARR_SERVER_URL` is set to an empty string so Recyclarr 9 starts a temporary local server for the duration of the sync.

| App | TRaSH profiles | Quality definition | Media naming | Custom format groups | Local score overrides |
|---|---|---|---|---|---|
| Sonarr | `Remux 2160p (Alternative)`, `[Anime] Remux-1080p` | `anime` | `jellyfin-tvdb` | `Golden Rule UHD`, `[Streaming Services] HD/UHD boost`, `Unwanted Formats` | `HULU` = `0` on anime; `x265 (no HDR/DV)` = `0` on `Remux 2160p (Alternative)` |
| Radarr | `Remux 2160p (Alternative)`, `[Anime] Remux-1080p` | `movie` | `jellyfin-tmdb` | `Golden Rule UHD`, `Unwanted Formats` | None |

- `propers_and_repacks` is `do_not_prefer` in both apps so TRaSH Repack custom formats decide.
- Both profiles refuse BR-DISK, LQ groups, upscales and 3D.
- The `HULU` override prevents Japanese raw HULU releases without subtitles from outscoring Crunchyroll releases with English subtitles.
- The `x265 (no HDR/DV)` override in Sonarr accepts well-seeded 1080p x265 BluRay season packs while higher-scoring 2160p releases still win.
- `media_naming` adds TVDB or TMDB IDs to folder names on new imports only.
- Live wiring checked on 2027-01-01: Seerr sets `animeSeriesType` to `anime` and defaults to `Remux 2160p (Alternative)` and `[Anime] Remux-1080p` (`id 9`). Prowlarr has 4 enabled indexers (3 synced to Sonarr and 3 to Radarr), plus `flaresolverr` (`http://flaresolverr:8191`). Sonarr (`tv` to `/media/series/downloads`) and Radarr (`movies` to `/media/movies/downloads`) notify Jellyfin on download and upgrade.
- Sonarr also carries an extra `anime` profile (`id 7`) next to Recyclarr's `[Anime] Remux-1080p` (`id 9`), and qBittorrent has an empty `radarr` category in `categories.json`.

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
| Seerr | TMDB | Search, titles, seasons, posters. It sends the TMDB ID to Radarr and the TVDB ID, read from TMDB, to Sonarr. |
| Seerr | Rotten Tomatoes, IMDb | Ratings on the detail page. A title without ratings returns 404, which Jellyfin Enhanced logs as a warning. |
| Jellyfin Enhanced | Seerr | Requests, through the Jellyfin server. It calls no provider itself. |
| Radarr | Radarr metadata server (TMDB data), TMDB | Film titles, years and release dates; images from `image.tmdb.org`. |
| Sonarr | Sonarr SkyHook (TVDB data), TVDB | Seasons, episode numbers and air dates; images from `artworks.thetvdb.com`. |
| Jellyfin, Movies library | TMDB, then OMDb | Film metadata and images (`Embedded Image Extractor` and `Screen Grabber` as image fallbacks). `EnableInternetProviders` is `false`. |
| Jellyfin, Shows library | TheTVDB plugin, AniList plugin, TMDB, OMDb | Series metadata: TVDB, AniList, OMDb. Seasons: TVDB, TMDB. Episodes: TVDB, AniList, TMDB, OMDb. Images: TVDB, AniList, TMDB (episodes use TVDB, TMDB, OMDb, `Embedded Image Extractor`, `Screen Grabber`). `Intro Skipper` is the media segment provider. |
| Recyclarr | TRaSH Guides on GitHub | Quality profiles, custom formats and release group tiers. Writes them into Sonarr and Radarr. No title metadata. |
| Intro Skipper | None | Finds intros and credits from local audio files. |

NOTE: Seerr uses TMDB season numbers and Sonarr uses TVDB season numbers. For anime with long breaks, a request for season 1 in Seerr can monitor only TVDB season 1 in Sonarr. Monitor the other seasons in Sonarr.

NOTE: Sonarr uses absolute episode numbers only when the series type is `Anime`. Set `Anime Series Type` to `Anime` in Seerr's Sonarr settings for new anime requests.

NOTE: AniList keeps a separate entry for each anime season. It fills gaps that TVDB does not have, but TVDB comes first for season numbers.

### Jellyfin plugins

Live plugin directories in `/config/plugins` on 2027-01-01:

- `AniList` (`15.0.0.0`)
- `Intro Skipper` (`12.0.8.0`)
- `Jellyfin Enhanced` (`12.20.0.0`): links to `http://seerr:5055`
- `TheTVDB` (`24.0.0.0`)

WARNING: The AniList plugin searches by title for any series without an AniList ID, including live-action shows. On 2026-12-08 it matched *Mr. Robot* to a Korean CGI animation; see [`../incidents/2026-12-08-jellyfin-anilist-matches-live-action.md`](../incidents/2026-12-08-jellyfin-anilist-matches-live-action.md). To clean a series: remove the AniList ID in Edit Metadata, clear Tags and lock the Tags field.

## Playback and transcoding

`deploy/jellyfin` runs 3 init containers before starting Jellyfin:

- `patch-network-config` (`busybox:1.38`): repairs a missing `</NetworkConfiguration>` tag if needed and sets `KnownProxies` to `10.244.0.0/16`. It sets `PublishedServerUriBySubnet` to `all=https://jelly.yornik.eu`, disables `AutoDiscovery`, sets public ports to `443`, and sets Intel QSV options in `encoding.xml`.
- `install-libdvdcss` (`alpine:3.25`): installs `libdvdcss` from Alpine `edge/testing` into an `emptyDir` mounted at `/dvdcss`.
- `enable-video-transcode` (`alpine:3.25`): runs a one-time SQLite update guarded by `/config/.claude-migration-transcode-perms` to enable video transcoding (`Kind = 9`).

Hardware transcoding settings verified on the live pod:

- Resource request/limit: `gpu.intel.com/i915: "1"` from `manifests/intel-gpu-plugin/` (no `hostPath` mount of `/dev/dri`, and `privileged: false` stays explicit to prevent server-side apply regressions).
- Environment: `LIBVA_DRIVER_NAME=iHD` and `LIBVA_DRIVERS_PATH=/usr/lib/jellyfin-ffmpeg/lib/dri`.
- Supplemental groups: `44` (`render`) and `226` (`video`).
- `encoding.xml`: `HardwareAccelerationType` is `qsv`, both `VaapiDevice` and `QsvDevice` point to `/dev/dri/renderD128`, `EnableHardwareEncoding` is `true`, and `HardwareDecodingCodecs` includes `h264`, `vc1` and `hevc`.
- Health probes: both `livenessProbe` and `readinessProbe` hit `/health` with `timeoutSeconds: 30` so CPU load during library scans does not remove the pod from its Service.

## Storage, databases and backups

### Persistent volumes

All video-stack PVCs in namespace `jellyfin` (2 additional PVCs, `books-downloads-ssd` and `shelfmark-config-ssd`, carry `Prune=false` and belong to the books stack in [`books.md`](books.md)):

| PVC | Size | StorageClass | Access mode | Used by |
|---|---|---|---|---|
| `jellyfin-config` | `10Gi` | `local-path` | `ReadWriteOnce` | `jellyfin`, `jellyfin-backup` (node-pinned) |
| `jellyfin-backup-ssd` | `5Gi` | `truenas-ssd` | `ReadWriteOnce` | `jellyfin-backup` |
| `jellyfin-series` | `1Ti` | `smb` | `ReadOnlyMany` | `jellyfin` (`/media/series`, read-only) |
| `jellyfin-movies` | `1Ti` | `smb` | `ReadOnlyMany` | `jellyfin` (`/media/movies`, read-only) |
| `qbittorrent-series-rw` | `1Ti` | `smb-rw` | `ReadWriteMany` | `qbittorrent`, `sonarr` (`/media/series`, read-write) |
| `qbittorrent-movies-rw` | `1Ti` | `smb-rw` | `ReadWriteMany` | `qbittorrent`, `radarr` (`/media/movies`, read-write) |
| `qbittorrent-config-ssd` | `5Gi` | `truenas-ssd` | `ReadWriteOnce` | `qbittorrent` |
| `seerr-config-ssd` | `2Gi` | `truenas-ssd` | `ReadWriteOnce` | `seerr` |
| `sonarr-config-ssd` | `5Gi` | `truenas-ssd` | `ReadWriteOnce` | `sonarr` |
| `radarr-config-ssd` | `5Gi` | `truenas-ssd` | `ReadWriteOnce` | `radarr` |
| `prowlarr-config-ssd` | `2Gi` | `truenas-ssd` | `ReadWriteOnce` | `prowlarr` |
| `recyclarr-config-ssd` | `1Gi` | `truenas-ssd` | `ReadWriteOnce` | `recyclarr` |

- `jellyfin-series` and `qbittorrent-series-rw` mount `//192.168.1.42/lilnasx/shared_evreyone/series`.
- `jellyfin-movies` and `qbittorrent-movies-rw` mount `//192.168.1.42/lilnasx/shared_evreyone/movies`.
- Init containers in `sonarr` and `radarr` create `downloads/.ignore` inside those shares so Jellyfin ignores unfinished downloads.
- Because SMB has no hardlinks, Sonarr and Radarr copy finished downloads that are still seeding.
- Sonarr, Radarr and qBittorrent share identical mount paths (`/media/series` and `/media/movies`), so no remote path mapping is needed.

WARNING: MeTube downloads go to an `emptyDir` volume with `sizeLimit: 20Gi` (pod `ephemeral-storage` limit `22Gi`). Any restart, node drain, eviction or Renovate image bump deletes all queued and finished files. Download files from the UI before merging updates.

### Databases

| App | Engine | Database(s) | Live size (2027-01-01) | Backup |
|---|---|---|---|---|
| Sonarr | `shared-pg` (CNPG Postgres 19) | `sonarr-main`, `sonarr-log` | `31 MB`, `9623 kB` | Continuous WAL + daily base backup to Hetzner S3 |
| Radarr | `shared-pg` (CNPG Postgres 19) | `radarr-main`, `radarr-log` | `16 MB`, `9039 kB` | Continuous WAL + daily base backup to Hetzner S3 |
| Prowlarr | `shared-pg` (CNPG Postgres 19) | `prowlarr-main`, `prowlarr-log` | `29 MB`, `12 MB` | Continuous WAL + daily base backup to Hetzner S3 |
| Seerr | `shared-pg` (CNPG Postgres 19) | `seerr` | `9487 kB` | Continuous WAL + daily base backup to Hetzner S3 |
| Jellyfin | SQLite on `local-path` | `/config/data/jellyfin.db` | `76 MB` | Nightly `jellyfin-backup` to `jellyfin-backup-ssd` |

- `shared-pg` databases keep `databaseReclaimPolicy: retain`. The old SQLite files stay on the app config PVCs as a fallback.
- Seerr connects to `shared-pg` with `DB_USE_SSL: "true"` and `DB_SSL_REJECT_UNAUTHORIZED: "false"`.

### Jellyfin nightly backup

`cronjob/jellyfin-backup` runs at `23:00` `Europe/Amsterdam` before the 00:00 ZFS snapshot and Hetzner cloudsync on TrueNAS.

| Item | Value |
|---|---|
| Source | `jellyfin-config` (scheduler pins the Job pod to the same node). |
| Destination | `jellyfin-backup-ssd` (`truenas-ssd`, `5Gi`). |
| Database dump | `/usr/bin/sqlite3 /config/data/jellyfin.db ".backup ..."`, checked with `PRAGMA integrity_check;`, compressed with `gzip -6`. |
| Config archive | `config.tar.gz` with `config/`, `root/`, `plugins/`, `data/ScheduledTasks` and `data/playlists`. |
| Excluded | `metadata/`, `data/subtitles`, `data/introskipper`, `cache/` and `log/` (rebuilt by Jellyfin). |
| Retention | 7 weekday directories (`Mon` to `Sun`); a failed run leaves the previous copy intact. |
| Latest run | `2026-12-31T22:00:17Z` (`Thu`, 17 s): `jellyfin.db.gz` 18 MB, `config.tar.gz` 13 MB. |

Follow [`database.md#how-to-restore-jellyfin`](database.md#how-to-restore-jellyfin) to restore Jellyfin from a weekday directory.

## Monitoring and upgrades

### Monitoring

- Namespace `jellyfin` has no app-specific `ServiceMonitor` or `PrometheusRule`.
- Failed `jellyfin-backup` or `recyclarr` runs trigger the cluster `KubeJobFailed` email alert.
- Pod restarts, PVC usage, Traefik errors and node issues rely on standard `kube-prometheus-stack` rules. See [`monitoring.md`](monitoring.md).

### Renovate rules

| Image | Version scheme | Patch and minor | Reason |
|---|---|---|---|
| `jellyfin/jellyfin` | Custom regex (`MAJOR.MINOR` or `MAJOR.MINOR.PATCH`) | Automerged | Handles the jump from `10.11.x` to `12.x`; rejects nightlies and per-arch tags. |
| `lscr.io/linuxserver/qbittorrent` | Custom regex (`_v<libtorrent>-ls<build>`) | Person merges (`groupName: null`) | libtorrent can change inside a build bump and rewrite resume data. |
| `lscr.io/linuxserver/sonarr`, `radarr`, `prowlarr` | Custom 4-segment regex (`-ls<revision>`) | Person merges (`groupName: null`) | Startup can migrate `shared-pg` schema. |
| `ghcr.io/seerr-team/seerr` | Default Docker versioning | Person merges (`groupName: null`) | Startup can migrate `shared-pg` schema. |
| `ghcr.io/alexta69/metube` | Date tag (`YYYY.MM.DD`) | Automerged | Restarts wipe the `emptyDir`; download files before merging. |
| `ghcr.io/recyclarr/recyclarr`, `flaresolverr`, `gluetun`, `keinos/sqlite3` | Default rules | Automerged patch and minor; majors wait | `gluetun` bumps restart qBittorrent and drop the MeTube proxy for about 1 minute. |

## How to check

1. Check pod readiness in namespace `jellyfin`:

   ```sh
   kubectl -n jellyfin get deploy,cronjob
   ```

   Expected result: all 9 Deployments show `1/1` ready (including `shelfmark`), and both CronJobs are present.

2. Check the last successful backup and Recyclarr sync times:

   ```sh
   kubectl -n jellyfin get cronjobs -o custom-columns='NAME:.metadata.name,SCHEDULE:.spec.schedule,LAST_SUCCESS:.status.lastSuccessfulTime'
   ```

   Expected result: `jellyfin-backup` succeeded within 24 hours, and `recyclarr` succeeded within 7 days.

3. Check that the `gluetun` proxy and qBittorrent ports are open:

   ```sh
   kubectl -n jellyfin get svc qbittorrent qbittorrent-proxy
   ```

   Expected result: `qbittorrent` exposes `8080` and `27834`, and `qbittorrent-proxy` exposes `8888` as `ClusterIP`.

4. Check the Jellyfin TLS certificate and public route:

   ```sh
   kubectl -n jellyfin get certificate jellyfin-tls
   ```

   Expected result: `READY` is `True`.

5. Check the `shared-pg` databases for the video stack:

   ```sh
   kubectl -n shared-pg get database
   ```

   Expected result: `prowlarr-main`, `prowlarr-log`, `radarr-main`, `radarr-log`, `sonarr-main`, `sonarr-log` and `seerr` show `APPLIED` `true`.
