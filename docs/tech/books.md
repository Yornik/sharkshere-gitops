# Books stack

This file describes the book search, ingest, metadata, library and backup stack of the cluster. It covers Shelfmark in namespace `jellyfin` and Grimmory with MariaDB in namespace `grimmory`. We read live cluster facts on 2026-12-26.

## Documents

| Document | Read it when |
|---|---|
| [`../styleguide.md`](../styleguide.md) | You write or edit documents and manifest comments. |
| [`README.md`](README.md) | You need the storage classes, the traffic flow or the application inventory. |
| [`database.md`](database.md) | You compare the MariaDB backup with the Postgres clusters and Jellyfin. |
| [`monitoring.md`](monitoring.md) | You check alert coverage and gaps. |
| [`renovate.md`](renovate.md) | You check why Grimmory image bumps wait for a person. |
| [`../runbooks/shelfmark.md`](../runbooks/shelfmark.md) | You set up, troubleshoot or restore Shelfmark. |
| [`../runbooks/grimmory.md`](../runbooks/grimmory.md) | You operate Grimmory, set up Send to Kindle or restore MariaDB. |
| [`../runbooks/seerr-sonarr.md`](../runbooks/seerr-sonarr.md) | You work on Prowlarr, FlareSolverr or qBittorrent in `jellyfin`. |
| [`../runbooks/nas.md`](../runbooks/nas.md) | You plan a TrueNAS restart or repair a read-only iSCSI volume. |

## At a glance

| Item | Value |
|---|---|
| Search and request UI | Shelfmark (`shelfmark-lite:v1.9.1`, UID 1000) in namespace `jellyfin`, tailnet only at `https://shelfmark.hedgehog-wage.ts.net`. |
| Library and reader UI | Grimmory (`v3.7.0`, UID 1000) in namespace `grimmory`, public at `https://books.yornik.eu`. |
| Database | Dedicated MariaDB `12.3.4` LTS (`deploy/grimmory-mariadb`, UID 999) on `grimmory-mariadb-iscsi`. |
| Release sources | Direct Download mirrors (via FlareSolverr), IRC `#ebooks` (`irc.irchighway.net:6697` TLS), and Prowlarr to qBittorrent (Mullvad VPN). |
| Metadata providers | Shelfmark: Google Books (default), Hardcover, Open Library. Grimmory: embedded file tags first, then Goodreads and Google Books on BookDrop. |
| Staging and library | `books-downloads-ssd` (RWX, 10 Gi) for torrents and audiobooks; `grimmory-data-ssd` (5 Gi) for `/app/data` and `/bookdrop`; `grimmory-books-ssd` (50 Gi) for `/books`. |
| Backups | Nightly logical dump by `grimmory-db-backup` at 23:15 Europe/Amsterdam onto `grimmory-backup-ssd` (7 weekday copies). NAS snapshots NFS volumes at 00:00 and syncs to Hetzner. |
| Reader delivery | Web reader, Kobo sync (KEPUB conversion), KOReader sync, OPDS, and Send to Kindle over Resend SMTPS (`:465`). |
| DNS and DANE | `books.yornik.eu` CNAME to `jump.fedishark.eu` via ExternalDNS; daily TLSA record on `_443._tcp.books.yornik.eu`. |
| Upgrades | Renovate automerges Shelfmark patches and minors. A person merges Grimmory bumps because startup runs Flyway migrations. |

## Book request and delivery pipeline

A book moves from search to reader across 2 namespaces. Shelfmark runs in `jellyfin` so it shares Prowlarr, FlareSolverr, qBittorrent and the `books-downloads-ssd` staging volume. Grimmory runs in `grimmory` with its own MariaDB instance and public ingress.

```mermaid
flowchart TB
  TailUser(["Tailnet device"])
  Reader(["Public user<br/>Web, Kobo, KOReader, OPDS"])
  Traefik["Edge HAProxy -> Tailscale<br/>-> Traefik books.yornik.eu"]
  Resend(["Resend SMTPS :465<br/>books@yornik.eu -> Kindle"])

  subgraph GNS["Namespace grimmory"]
    Grimmory["Grimmory :6060<br/>v3.7.0, BookDrop + library"]
    DropPVC[("PVC grimmory-data-ssd<br/>/bookdrop + /app/data")]
    BooksPVC[("PVC grimmory-books-ssd<br/>/books library")]
    MariaDB[("MariaDB 12.3 LTS :3306<br/>grimmory-mariadb-iscsi")]
  end

  subgraph JNS["Namespace jellyfin"]
    TSProxy["Tailscale Ingress<br/>shelfmark.hedgehog-wage.ts.net"]
    Shelfmark["Shelfmark :8084<br/>shelfmark-lite v1.9.1"]
    Flare["FlareSolverr :8191<br/>ClusterIP only"]
    Prowlarr["Prowlarr :9696<br/>book indexers"]
    StagePVC[("PVC books-downloads-ssd<br/>RWX /books staging")]
    subgraph QBPod["Pod qbittorrent"]
      QBit["qBittorrent :8080<br/>category books"] --- Gluetun["gluetun<br/>Mullvad WireGuard"]
    end
  end

  subgraph ExtSrc["External sources"]
    DDL(["Direct Download mirrors<br/>AA, Libgen, WeLib, Z-Lib, OceanofPDF"])
    IRC(["IRC #ebooks<br/>irc.irchighway.net :6697 TLS"])
    Indexers(["Torrent indexers"])
    Peers(["BitTorrent peers"])
  end

  TailUser -->|"1. search + request"| TSProxy --> Shelfmark
  Shelfmark -->|"2a. HTTPS + DoH (home IP)"| DDL
  Shelfmark -.->|"Cloudflare challenge"| Flare -.->|"home IP"| DDL
  Shelfmark -->|"2b. TLS :6697 (home IP)"| IRC
  Shelfmark -->|"2c. search"| Prowlarr -->|"home IP"| Indexers
  Shelfmark -->|"3. queue torrent"| QBit
  Gluetun <-->|"VPN tunnel"| Peers
  QBit -->|"4. save to /books"| StagePVC
  StagePVC -->|"5. read finished files"| Shelfmark
  Shelfmark -->|"6. HTTP upload ebooks<br/>(BookDrop API)"| Grimmory
  Grimmory -->|"7. stage in /bookdrop"| DropPVC
  Grimmory -->|"8. review + finalize<br/>into /books"| BooksPVC
  Grimmory <-->|"TCP :3306"| MariaDB
  Reader <-->|"HTTPS :443"| Traefik <--> Grimmory
  Grimmory -->|"Send to Kindle"| Resend
```

- Only qBittorrent torrent traffic leaves through the `gluetun` Mullvad VPN tunnel. Direct Downloads, FlareSolverr solves, IRC and Prowlarr searches leave from the home address.
- Direct Download enables Anna's Archive (`annas-archive.gd`), Libgen, WeLib, Z-Library (`z-lib.sk`) and OceanofPDF (`oceanofpdf.com`) with DNS-over-HTTPS on.
- IRC connects over TLS port 6697 to `irc.irchighway.net` channel `#ebooks` and queries `searchook`. Shelfmark caches the IRC index in `/config/irc_cache.json`.
- Prowlarr queries 4 enabled torrent indexers with book category `7000`: BookVault (API), 1337x, Nyaa.si and The Pirate Bay.
- Shelfmark queues book torrents in qBittorrent under category `books` with save path `/books`. Both pods run as UID/GID 1000 and mount `books-downloads-ssd` at `/books`.
- For ebooks (`epub`, `mobi`, `azw3`, `fb2`, `djvu`, `cbz`, `cbr`), Shelfmark renames the file and uploads it over HTTP to `http://grimmory.grimmory.svc.cluster.local:6060` (`BOOKS_OUTPUT_MODE=booklore`, `BOOKLORE_DESTINATION=bookdrop`).
- For audiobooks (`m4b`, `mp3`, `flac` and other audio formats), Shelfmark writes finished files to `/books` on `books-downloads-ssd` instead of uploading to BookDrop.
- Grimmory watches `/bookdrop` for new files, extracts embedded tags and fetches metadata. An operator reviews each entry in BookDrop and finalizes the import into `/books`, which removes the staging file.

## Where the metadata comes from

Shelfmark and Grimmory query separate metadata providers. Shelfmark uses metadata only to search and pick releases. Grimmory builds the catalog in MariaDB and stores cover images in `/app/data/images`.

```mermaid
flowchart LR
  subgraph Apps["Books stack"]
    SM["Shelfmark<br/>search + request UI<br/>caches covers + TTLs"]
    GRDrop["Grimmory BookDrop<br/>ingest staging<br/>auto-fetch on drop"]
    GRLib["Grimmory library<br/>/books<br/>PREFER_EMBEDDED"]
  end

  subgraph Providers["External metadata providers"]
    HC[("Hardcover<br/>API key in Shelfmark")]
    OL[("Open Library<br/>no key")]
    GB[("Google Books<br/>API key in Shelfmark")]
    GR[("Goodreads<br/>autocomplete + scrape")]
    AMZ[("Amazon<br/>amazon.com")]
  end

  subgraph Local["Local files and state"]
    DB[("MariaDB + /app/data/images<br/>no write-back to /books")]
    Embedded[("Embedded file tags<br/>EPUB / PDF / CBZ")]
  end

  SM -->|"enabled (auto-remove)"| HC
  SM -->|"enabled"| OL
  SM -->|"default"| GB
  GRDrop -->|"2nd choice"| GB
  GRDrop -->|"1st choice"| GR
  GRDrop -.->|"enabled, not in p1/p2"| AMZ
  GRDrop -->|"fetched metadata + covers"| DB
  GRLib -->|"library state"| DB
  GRLib -->|"reads tags first"| Embedded
```

| App | Provider | What it fetches |
|---|---|---|
| Shelfmark | Google Books (default) | Search results, titles, authors, ISBNs and covers with a configured API key. |
| Shelfmark | Hardcover (enabled) | Search metadata with a configured API key. Removes a book from the Hardcover list on download (`HARDCOVER_AUTO_REMOVE_ON_DOWNLOAD=true`); periodic list sync stays off. |
| Shelfmark | Open Library (enabled) | Search metadata without an API key. |
| Grimmory library (`/books`) | Embedded file tags (`PREFER_EMBEDDED`) | Reads title, author, publisher, ISBN and cover from the ebook file first. |
| Grimmory BookDrop | Goodreads (1st choice) | Runs automatically when a file lands in `/bookdrop` (`metadataDownloadOnBookdrop=true`). Fills missing fields and fetches Goodreads IDs and covers. |
| Grimmory BookDrop | Google Books (2nd choice) | Fallback provider when Goodreads misses a field. |
| Grimmory (manual refresh) | Amazon (`amazon.com`) | Enabled in v3.7.0 defaults for manual searches and on-demand public reviews; outside the automatic `p1`/`p2` chain. |

NOTE: Grimmory runs with `app_settings` defaults for metadata providers (`auto_book_search=false`, `cover_image_resolution=250x350`, `replaceMode=REPLACE_MISSING`). Optional Grimmory providers stay off: Open Library, Hardcover, ComicVine, Apple Books, Audible, Lubimyczytać, RanobeDB and Douban.

NOTE: Grimmory keeps `saveToOriginalFile` off for all formats. Fetched metadata stays in MariaDB and covers stay in `/app/data/images`, so Grimmory does not modify original files in `/books`.

NOTE: Shelfmark caches covers in `/config/covers` (500 MiB cap) and caches search responses for 300 seconds and book records for 600 seconds.

## Storage and backups

The books stack uses 6 PersistentVolumeClaims across 2 namespaces. Every PVC carries `argocd.argoproj.io/sync-options: Prune=false` because both `truenas-ssd` and `truenas-ssd-iscsi` use `reclaimPolicy: Delete`.

```mermaid
flowchart LR
  subgraph Cluster["Cluster workloads"]
    SM["Shelfmark<br/>ns jellyfin"]
    QB["qBittorrent<br/>ns jellyfin"]
    GR["Grimmory<br/>ns grimmory"]
    DB["MariaDB 12.3 LTS<br/>ns grimmory"]
  end

  Cron["CronJob grimmory-db-backup<br/>23:15 Europe/Amsterdam<br/>mariadb-dump --single-transaction"]

  subgraph NFS["TrueNAS truenas-ssd (NFS)"]
    SMPVC[("shelfmark-config-ssd<br/>2 Gi RWO<br/>settings + SQLite")]
    StagePVC[("books-downloads-ssd<br/>10 Gi RWX<br/>download staging")]
    BooksPVC[("grimmory-books-ssd<br/>50 Gi RWO<br/>/books library")]
    DataPVC[("grimmory-data-ssd<br/>5 Gi RWO<br/>/app/data + /bookdrop")]
    BackPVC[("grimmory-backup-ssd<br/>5 Gi RWO<br/>7 weekday .sql.gz dumps")]
  end

  subgraph ISCSI["TrueNAS truenas-ssd-iscsi (block)"]
    DBPVC[("grimmory-mariadb-iscsi<br/>5 Gi RWO zvol<br/>live InnoDB")]
  end

  subgraph Offsite["NAS protection"]
    ZFS["TrueNAS ZFS snapshot<br/>00:00 Europe/Amsterdam"]
    Cloud[("Hetzner cloudsync<br/>off-site copy")]
  end

  SM --> SMPVC
  SM & QB --> StagePVC
  GR --> BooksPVC
  GR --> DataPVC
  DB -->|"TCP :3306"| Cron -->|"gzip + verify +<br/>atomic mv"| BackPVC
  DB --> DBPVC

  NFS --> ZFS --> Cloud
```

| Volume | Namespace | Class and mode | Size | Content and backup path |
|---|---|---|---|---|
| `grimmory-mariadb-iscsi` | `grimmory` | `truenas-ssd-iscsi`, RWO | 5 Gi | Live MariaDB 12.3.4 InnoDB files (`/var/lib/mysql`). Block storage gives real `fsync` without NFS lock stalls. NAS file-level snapshots do not cover the zvol; `grimmory-db-backup` dumps it nightly. |
| `grimmory-backup-ssd` | `grimmory` | `truenas-ssd`, RWO | 5 Gi | Nightly logical SQL dumps (`grimmory-Mon.sql.gz` to `grimmory-Sun.sql.gz`). Covered by the 00:00 NAS ZFS snapshot and Hetzner cloudsync. |
| `grimmory-books-ssd` | `grimmory` | `truenas-ssd`, RWO | 50 Gi | Managed library files (`/books`). Covered by NAS ZFS snapshots and Hetzner cloudsync. |
| `grimmory-data-ssd` | `grimmory` | `truenas-ssd`, RWO | 5 Gi | Cover cache (`/app/data/images`), temp metadata and `/bookdrop` queue. Covered by NAS ZFS snapshots and Hetzner cloudsync. |
| `shelfmark-config-ssd` | `jellyfin` | `truenas-ssd`, RWO | 2 Gi | Shelfmark settings, plugin JSON files, SQLite (`users.db`, `torrent_ledger.db`), IRC cache and cover cache. Covered by NAS ZFS snapshots and Hetzner cloudsync. |
| `books-downloads-ssd` | `jellyfin` | `truenas-ssd`, RWX | 10 Gi | Owned by `qbittorrent` and shared at `/books` with `shelfmark`. Staging storage for ebooks and output directory for audiobooks. |

### MariaDB nightly backup

Grimmory requires MariaDB (`mariadb-java-client` and `flyway-mysql`) and cannot use PostgreSQL on `shared-pg`. The CronJob `grimmory-db-backup` bridges the iSCSI database into the NAS snapshot schedule each night.

| Item | Value |
|---|---|
| Schedule | Daily at 23:15 Europe/Amsterdam, between `jellyfin-backup` (23:00) and `vaultwarden-sqlite-backup` (23:30), before the 00:00 NAS snapshot. |
| Method | `mariadb-dump --single-transaction --routines --triggers` over TCP from `grimmory-mariadb:3306`, compressed with `gzip -6`. |
| Integrity check | Runs `gzip -t` and checks for `Dump completed` in the last 5 lines before moving the temp file into place. |
| Retention | 7 rotating weekday files, `grimmory-Mon.sql.gz` through `grimmory-Sun.sql.gz`. |
| Image | `public.ecr.aws/docker/library/mariadb:12.3.4`, matching `deploy/grimmory-mariadb` so pulls do not hit Docker Hub limits. |
| Restore | Scale `deploy/grimmory` to 0 and stream a weekday dump into `grimmory-mariadb`. See [`../runbooks/grimmory.md`](../runbooks/grimmory.md#e-restore). |

NOTE: Shelfmark has no separate SQLite online-backup CronJob. Restore `/config` from a TrueNAS ZFS snapshot after scaling `deploy/shelfmark` to 0. See [`../runbooks/shelfmark.md`](../runbooks/shelfmark.md#e-restore).

## Delivery and reader access

- `books.yornik.eu` enters through edge HAProxy (PROXY v2), dual Tailscale proxies and stateless Traefik (TLS from `cert-manager` via Cloudflare DNS-01).
- `fail2ban-grimmory` guards `/api/v1/auth/login` only (30 answers with status 401 to 403 in 10 minutes trigger a 1-hour ban). OPDS, Kobo and KOReader sync skip fail2ban so a stale token behind home NAT does not ban the household.
- ExternalDNS publishes `books.yornik.eu` as a CNAME to `jump.fedishark.eu` from `svc/grimmory`. Consolidated `cronjob/dane-updater` updates `_443._tcp.books.yornik.eu` every 15 minutes.
- Kobo sync converts EPUB files to KEPUB on the fly up to 100 MiB and forwards unknown requests to the Kobo Store.
- Send to Kindle delivers EPUB files over Resend SMTPS (`smtp.resend.com:465`, sender `books@yornik.eu`). `mail-updater-yornik` publishes SPF, DKIM and DMARC for `yornik.eu`.
- Grimmory runs 4 scheduled internal tasks: `SYNC_LIBRARY_FILES` (daily 01:00), `UPDATE_BOOK_RECOMMENDATIONS` (daily 01:30), `CLEANUP_DELETED_BOOKS` (Monday 00:40) and `CLEANUP_TEMP_METADATA` (Monday 00:45).
- `shelfmark.hedgehog-wage.ts.net` is tailnet only (`tag:k8s`) with built-in local authentication (`AUTH_METHOD=builtin`) and an API key in `manifests/shelfmark/secret.enc.yaml`.

## Monitoring and upgrades

- Neither Grimmory nor Shelfmark exports Prometheus metrics. Alerting relies on the default `kube-prometheus-stack` rules: `KubePodCrashLooping`, `KubeDeploymentReplicasMismatch`, `KubePersistentVolumeFillingUp` and `KubeJobFailed`.
- No custom PrometheusRule watches `grimmory-db-backup` for a missed schedule yet. `KubeJobFailed` catches a failed run, but a suspended CronJob stays silent.
- All 3 Deployments (`grimmory`, `grimmory-mariadb` and `shelfmark`) use the `Recreate` strategy because they mount `ReadWriteOnce` volumes.
- Renovate pins Grimmory, MariaDB and Shelfmark by amd64 image digest. Grimmory bumps disable automerge because startup runs Flyway migrations against MariaDB.

## How to check

1. Check the pods in namespace `grimmory`:

   ```sh
   kubectl -n grimmory get pods
   ```

   Expected result: `grimmory` and `grimmory-mariadb` show `1/1 Running`.

2. Check the Shelfmark pod:

   ```sh
   kubectl -n jellyfin get pods -l app.kubernetes.io/name=shelfmark
   ```

   Expected result: `shelfmark` shows `1/1 Running`.

3. Check the public Grimmory health endpoint:

   ```sh
   curl -fsS https://books.yornik.eu/api/v1/healthcheck
   ```

   Expected result: HTTP 200 with a healthy status answer.

4. Check the tailnet Shelfmark health endpoint from a tailnet device:

   ```sh
   curl -fsS https://shelfmark.hedgehog-wage.ts.net/api/health
   ```

   Expected result: HTTP 200.

5. Check the latest MariaDB backup job:

   ```sh
   kubectl -n grimmory get jobs --sort-by=.metadata.creationTimestamp
   ```

   Expected result: the newest `grimmory-db-backup-*` job shows `Complete` from last night at 23:15 Europe/Amsterdam.
