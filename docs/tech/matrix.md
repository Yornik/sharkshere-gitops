# Matrix

This file describes the Matrix deployment of the cluster. It covers the homeserver, the IRC bridge, MatrixRTC calls, the Cinny web client, media storage, DNS zones and operations. Initial cluster facts were read on 2026-11-28.

## Documents

| Document | Read it when |
|---|---|
| [`README.md`](README.md) | You need the storage classes or the application inventory. |
| [`../runbooks/tuwunel.md`](../runbooks/tuwunel.md) | You deploy, register a user, check, restore or repair the stack. |
| [`database.md`](database.md) | You need where the shared Hetzner S3 credentials come from. |
| [`monitoring.md`](monitoring.md) | You touch Prometheus, Grafana or alerts. |
| [`../runbooks/livekit.md`](../runbooks/livekit.md) | You deploy, check or rotate the keys of the call service. |
| [`../runbooks/cinny.md`](../runbooks/cinny.md) | You deploy, configure or troubleshoot the Cinny web client on `chat.yornik.eu`. |

## At a glance

| Item | Value |
|---|---|
| Homeserver | Tuwunel, the official successor to conduwuit. 1 replica. |
| Zones | `finfra.party` (homeserver, media links, MatrixRTC) and `yornik.eu` (`chat.yornik.eu` for Cinny). |
| Public hosts | `finfra.party` (client API, federation, well-known), `media.finfra.party` (IRC media links), `rtc.finfra.party` (MatrixRTC calls) and `chat.yornik.eu` (Cinny web client). |
| User IDs | `@user:finfra.party`. The `server_name` is the apex. IT CANNOT CHANGE after the first boot. |
| Federation | On `:443`, and not on `:8448`. The homeserver serves its own `/.well-known/matrix/server`. |
| State | RocksDB on a `truenas-ssd-iscsi` PVC, 5 Gi, `Recreate` strategy. |
| Media | `s3://tuwunel-media` in Hetzner Object Storage (`nbg1`). No local media. |
| S3 keys | The same Hetzner credentials the CNPG clusters archive WAL with. |
| Bridge | Heisenbridge, an appservice. IRC users get media links on `media.finfra.party`. |
| Calls | LiveKit SFU on `jump-eu-central` (Ansible) and `lk-jwt-service` in namespace `livekit`. |
| Web client | Cinny v5 on `chat.yornik.eu` in namespace `cinny`, locked to `finfra.party`. |
| Backups | Nightly online RocksDB backup, 3 generations, on its own NAS volume. |
| Registration | Token-gated. The first account to register becomes the server admin. |
| Mail | None. The zone publishes a reject-all SPF and DMARC. |
| DANE | TLSA records for all 4 public hosts, published daily. Both zones run DNSSEC. |

## How the parts connect

```mermaid
flowchart TB
  Net(["Internet"])
  subgraph Edge["Hetzner Cloud (edge)"]
    HAProxy["HAProxy (L4 :443)<br/>PROXY v2"]
    SFU["LiveKit SFU (jump-eu-central)<br/>systemd / Ansible<br/>signal :7880 (tailnet)<br/>media UDP :7882, TCP :7881"]
  end
  Mesh{{"Tailscale mesh"}}
  subgraph Cluster["Home cluster (Talos, Intel N150)"]
    Traefik["Traefik<br/>TLS termination (Let's Encrypt)"]
    subgraph CinnyNS["Namespace cinny"]
      Cinny["Cinny (nginx :8080)<br/>static SPA, locked to finfra.party<br/>/public/element-call/"]
      CinnyCM["ConfigMap cinny-config<br/>config.json + nginx.conf"]
    end
    subgraph Matrix["Namespace matrix"]
      Bridge["Heisenbridge :9898<br/>IRC bridge appservice"]
      Tuwunel["Tuwunel :8008<br/>@user:finfra.party, OIDC<br/>URL previews, x86-64-v3<br/>1 replica, Recreate"]
      Reg["Appservice Secrets<br/>heisenbridge + lk-jwt"]
    end
    subgraph LiveKit["Namespace livekit"]
      LKJwt["lk-jwt-service :8080<br/>appservice mode<br/>Secret lk-jwt-as<br/>CreateRoom via /twirp/"]
      SFUEgress["Service livekit-sfu :7880<br/>Tailscale ExternalName egress"]
    end
    subgraph DNSNS["Namespace external-dns"]
      ExtDNS["external-dns<br/>Service annotations"]
      Cron["DNS policy CronJobs"]
    end
  end
  ISCSI[("TrueNAS truenas-ssd-iscsi<br/>RWO ext4 zvol, real fsync<br/>RocksDB, not NFS")]
  S3[("Hetzner Object Storage (nbg1)<br/>s3://tuwunel-media<br/>shared CNPG S3 keys")]
  CF["Cloudflare DNSSEC zones<br/>finfra.party + yornik.eu"]

  Net -->|"HTTPS :443 (no :8448)"| HAProxy
  Net <-->|"ICE media: UDP :7882, TCP :7881<br/>(direct, bypasses home)"| SFU
  HAProxy -->|"PROXY v2"| Mesh
  SFU <-->|":7880 (signalling + /twirp/)"| Mesh
  SFU -.->|"signed /sfu_webhook<br/>(via rtc.finfra.party)"| HAProxy
  Mesh -->|":443"| Traefik
  Mesh <-->|"tailnet :7880"| SFUEgress

  Traefik -->|"chat.yornik.eu<br/>SAMEORIGIN, rate-limit"| Cinny
  Traefik -->|"media.finfra.party<br/>/m, rewrite middleware"| Bridge
  Traefik -->|"finfra.party<br/>client, federation, /.well-known,<br/>OIDC; fail2ban (auth), reg rate-limit"| Tuwunel
  Traefik -->|"rtc.finfra.party<br/>/sfu/get, /get_token,<br/>/delegate_delayed_leave,<br/>/sfu_webhook, /healthz"| LKJwt
  Traefik -->|"rtc.finfra.party<br/>/rtc, /twirp/"| SFUEgress

  CinnyCM -.->|"read-only subPath"| Cinny
  LKJwt <-->|"MSC4512 rtc/livekit<br/>MSC4502 is_joined :8008"| Tuwunel
  Tuwunel <-->|"appservice :9898 / :8008"| Bridge
  Reg -.->|"appservice_dir (both)"| Tuwunel
  Reg -.->|"-c (heisenbridge)"| Bridge

  Tuwunel --->|"RocksDB"| ISCSI
  Tuwunel --->|"S3 media"| S3
  ExtDNS -.->|"DNS records"| CF
  Cron -.->|"CAA, SPF/DMARC (finfra.party)<br/>TLSA _443._tcp (4 hosts)"| CF
```

## The zone

`finfra.party` is a zone of its own in the same Cloudflare account as the other public zones. It serves nothing except this deployment, so the homeserver answers on the apex and no delegation exists.

- The apex `finfra.party` routes everything to Tuwunel: the client API, the federation API and both well-known files. Tuwunel serves `/.well-known/matrix/server` and `/.well-known/matrix/client` itself, so no second web server publishes them. Traefik cannot serve static files, which makes this the simple option.
- Federation peers default to port `:8448`. This cluster does not forward `:8448`; the well-known server file answers `{"m.server": "finfra.party:443"}` and peers follow it. Federation rides the same Traefik entrypoint as every other host.
- DNSSEC was switched on in Cloudflare on 2026-11-28. The DS record was live at the `.party` registry the same day, verified against the TLD nameservers.
- Daily CronJobs publish TLSA records for `_443._tcp.finfra.party`, `_443._tcp.media.finfra.party`, `_443._tcp.rtc.finfra.party` and `_443._tcp.chat.yornik.eu`. See `manifests/external-dns/`.
- ExternalDNS annotations on `svc/cinny` publish `chat.yornik.eu` as a CNAME to `jump.fedishark.eu` in the `yornik.eu` zone, which runs DNSSEC.
- A weekly CronJob publishes a CAA record: only Let's Encrypt issues for the zone.
- A weekly CronJob publishes a reject-all SPF and DMARC. The zone sends no mail: the homeserver sends no password-reset or verification mail.

## The homeserver

Tuwunel keeps all local state in one RocksDB database directory.

- The database lives on a `ReadWriteOnce` PVC on `truenas-ssd-iscsi`: ext4 on a zvol of the SSD mirror, with `sync=standard`. Each commit gets a real `fsync`. RocksDB takes file locks that NFS cannot provide, so the volume is block storage by design. See [`database.md`](database.md#storage) for the NFS-lock incidents that moved the other databases to this class first.
- The Deployment uses the `Recreate` strategy. A rolling update on an RWO volume deadlocks on `FailedAttachVolume`.
- The image is pinned to the `x86-64-v3` platform digest of the `latest` index, because the nodes are Intel N150 (Twin Lake) and v3 is the highest level they run (no AVX-512). Upstream recommends v2 or better for RocksDB CRC32 performance. Renovate tracks `latest`, but a digest bump of this image does not automerge: `renovate.json5` turns automerge off, because a multi-arch bump can name the index or the baseline amd64 manifest, and a person re-pins the v3 manifest of the new latest.
- The node seccomp default blocks the three `io_uring` syscalls. Upstream documents this as harmless: the engine falls back to synchronous reads. The default profile is not relaxed.
- Registration is token-gated. The token sits in the Secret `tuwunel-app`; tell it only to people who can create an account. The first account to register joins the admin room and holds the server.
- The built-in OIDC authorization server runs with native authentication (`TUWUNEL_AUTHENTICATION__OIDC__NATIVE_AUTH`). It is the server side of next-generation Matrix auth. Clients that speak OAuth talk to Tuwunel directly. The local login page serves under `/_tuwunel/oidc/native`. The issuer is the well-known client URL, `https://finfra.party`. The server starts at boot, so a flip of the switch needs one pod restart. The classic password login stays as it was. Element's "Link new device" (QR sign-in) rides this server. The rendezvous handshake finishes as an OAuth device grant, which carries no redirect URI.
- The phishing gate of that OAuth surface is `oidc_require_client_approval`, on by default. A newly registered client receives no grant until one click on the consent page approves it. Dynamic client registration stays open on purpose. A redirect-host allowlist would break the scheme redirects of mobile clients. The registration endpoint carries its own rate limit (`middleware-registration-ratelimit.yaml`): a registration flood answers 2xx, so fail2ban never sees it, and every record lands in the RocksDB database.
- The fail2ban route in `ingressroute.yaml` covers the OIDC login and device pages. It does not cover the OIDC token endpoint. The QR device grant polls it with `400 authorization_pending` until approval. Counting those 400s would ban the linking device itself.
- The admin commands run from the admin room `#admins:finfra.party` with the `!admin` prefix.

## Media

No media touches the PVC.

- Tuwunel stores media through its S3 storage provider in the bucket `s3://tuwunel-media` on `nbg1.your-objectstorage.com`. The provider list holds only `media_on_s3`, so uploads bypass the volume and the RocksDB directory stays small.
- The credentials are the Secret `cnpg-s3-wal` in the namespace `matrix`: the same Hetzner S3 keys the CNPG clusters archive WAL with. One key reaches every bucket of the project. See [`database.md`](database.md#backups-and-restore) for the other copies.
- Tuwunel pings the bucket at startup. Wrong credentials stop the pod with a clear error, so a broken secret copy is loud here.
- The bucket was created on 2026-11-28, before the first sync, with the same keys.
- Server-side URL previews are enabled for any host that resolves to a public IP (`TUWUNEL_MEDIA__URL_PREVIEW__DOMAIN_EXPLICIT_ALLOWLIST='["*"]'`). Tuwunel keeps its default `network.http.ip_range_denylist` (RFC1918 covering the home LAN and 10.x cluster CIDRs, CGNAT `100.64.0.0/10` and ULA `fc00::/7` covering Tailscale, loopback, and link-local), with preview spider and media limits raised to `6 MiB` and `75 MiB`.

## The bridge

Heisenbridge brings IRC to Matrix as a bouncer. It holds no database; its state lives in the rooms it creates, so a restart needs no volume.

- Tuwunel and Heisenbridge read one registration file from one Secret. The `as_token` and `hs_token` in it are the whole of the trust between the two.
- Tuwunel pushes transactions to `http://heisenbridge.matrix.svc.cluster.local:9898` over the in-cluster Service. The bridge calls back on `http://tuwunel.matrix.svc.cluster.local:8008`. Nothing between them crosses the edge.
- The control room owner is `@yorde:finfra.party`. A DM with `@heisenbridge:finfra.party` opens the bridge help.
- A Matrix user who sends a file to a bridged channel gets a link on IRC, not a DCC transfer. The bridge prints `https://media.finfra.party/m/<media_id>/<checksum>/<filename>` and streams the file from the homeserver when someone opens it.
- The short `/m/` path comes from the registration file. The Traefik middleware `media-rewrite` restores the bridge's hardcoded route shape, `/_heisenbridge/media/finfra.party/...`, before the request reaches the bridge. The two halves must change together.
- The checksum in the link is an HMAC over the media ID. It stops enumeration of other people's uploads. That part of the URL cannot be shortened.

## Backups

The database backs up nightly, online, through the engine that owns it.

- Tuwunel copies its RocksDB database with the RocksDB Backup engine: `!admin server backup-database` in the admin room, or a SIGUSR2 that runs the same command (`admin.signal_execute`). The server keeps serving while the copy runs.
- The CronJob `tuwunel-backup` sends that signal at 04:43 Europe/Amsterdam every night. It execs into the server pod with a Role that reaches nothing but `pods/exec` in this namespace.
- The copies land on the PVC `tuwunel-backup-ssd` (class `truenas-ssd`). A backup is a plain file copy, so it needs none of the locks that keep the live database on iSCSI, and the NAS carries it off the node. 3 generations stay; the engine shares unchanged files between them.
- Restore: stop the server, start it once with `--restore-backup`, and it replaces the database from the newest generation before opening it. The steps are in the runbook.
- Media needs no backup step: it lives in the S3 bucket, outside the cluster.
- The nightly ZFS snapshot of the NAS `ssd_pool` covers both volumes as a second, crash-consistent layer.

## Calls (MatrixRTC)

Calls use LiveKit. The SFU runs on the jump host `jump-eu-central` under Ansible, not in the cluster. The edge forwards TCP only, so an SFU in the cluster has no public UDP path and would advertise the home IP address. The runbook: [`../runbooks/livekit.md`](../runbooks/livekit.md).

- The token service `lk-jwt-service` runs in the namespace `livekit`. Clients reach it on `rtc.finfra.party`.
- `lk-jwt-service` runs as an application service of Tuwunel. Tuwunel forwards `rtc/livekit` endpoints to it (MSC4512). `lk-jwt-service` checks caller room membership through `tuwunel.matrix.svc.cluster.local:8008` (MSC4502).
- The application service tokens sit in 2 SOPS files: `manifests/matrix/lk-jwt-registration.enc.yaml` and `manifests/livekit/lk-jwt-as.enc.yaml`. Rotate both files together.
- Tuwunel publishes the service URL with `TUWUNEL_WELL_KNOWN__LIVEKIT_URL`. Element X and Element Web read it from `/_matrix/client/v1/rtc/transports`, not from the well-known file.
- The signalling WebSocket (`/rtc`) and the admin API (`/twirp/`, which `lk-jwt-service` uses to create the room) go to `rtc.finfra.party`, through Traefik and a Tailscale egress Service, to port 7880 of the SFU on the tailnet.
- The SFU posts signed room events to `https://rtc.finfra.party/sfu_webhook`. `lk-jwt-service` sends delegated leaves from those events without polling.
- The `rtc.finfra.party` IngressRoute carries `traefik/security-headers`, no fail2ban and no rate-limit. Call setup produces legitimate 4xx retries from 1 home NAT address.
- The media goes straight to the jump host: UDP 7882 and TCP 7881. It never crosses the home uplink.
- The SFU advertises 1 IPv4 address. There is no failover to the second jump host.
- The key pair is in 2 SOPS files: `manifests/livekit/livekit-app.enc.yaml` and the Ansible `secrets.sops.yml`.

## Web client

Cinny serves the browser client at `https://chat.yornik.eu` from namespace `cinny`. The runbook: [`../runbooks/cinny.md`](../runbooks/cinny.md).

- The pod is stateless: 1 non-root nginx replica (`ghcr.io/cinnyapp/cinny`, UID 101) with a read-only root filesystem and a 16 Mi `/tmp` `emptyDir`.
- The browser runs the static app and calls `https://finfra.party` and `https://rtc.finfra.party` directly. The Cinny pod makes no in-cluster requests to Tuwunel or LiveKit.
- Kustomize builds a hashed ConfigMap (`cinny-config`) from `manifests/cinny/cinny-config.txt` and `manifests/cinny/nginx.conf`, mounted read-only via `subPath`. Config edits roll the Deployment automatically.
- `config.json` locks the client to `finfra.party` (`allowCustomHomeservers: false`) and disables email notification settings.
- Cinny embeds its bundled Element Call page from `/public/element-call/index.html` on the same origin. `cinny/security-headers` sets `X-Frame-Options: SAMEORIGIN` and restricts camera, microphone and display-capture to `self`.
- The IngressRoute applies `traefik/rate-limit` and omits fail2ban because the static pod handles no login requests.
- `manifests/traefik-config/` serves a signed `/.well-known/security.txt` for `chat.yornik.eu`.
- Cinny v5 uses classic password login (`m.login.password`). Native OIDC and QR device linking are not supported in Cinny yet.

## Monitoring

Tuwunel serves no Prometheus endpoint, so there is no ServiceMonitor for it and no application metric. The stack rides on the default rules plus one of its own:

- Default rules: `KubePodCrashLooping` sees a restart loop, the deployment rules see a pod that leaves the Service, `KubePersistentVolumeFillingUp` sees a filling volume, and `KubeJobFailed` fires when the nightly backup Job fails - the same path the jellyfin-backup Job pages through.
- Own rule: `MatrixBackupCronStale` (in `manifests/monitoring/prometheusrule-matrix.yaml`) fires when the backup CronJob has not scheduled a Job for over 26 hours. That is the failure a Job-level alert cannot see: nothing ran at all. The gate is the standing 60 minutes.

## How to check

1. Check the pods:

   ```sh
   kubectl -n matrix get pods
   ```

   Expected result: `tuwunel`, `heisenbridge` ready, 1 replica each.

2. Check discovery:

   ```sh
   curl -s https://finfra.party/.well-known/matrix/server
   ```

   Expected result: `{"m.server": "finfra.party:443"}`.

3. Check federation from the outside. The Federation Tester at <https://federationtester.matrix.org> reports `finfra.party` as OK once DNS propagates.

4. Check the OIDC server. It powers "Link new device" in Element:

   ```sh
   curl -s https://finfra.party/_matrix/client/v1/auth_metadata | jq -r .issuer
   ```

   Expected result: `https://finfra.party`. A "Not supported by your account provider" answer from Element means the switch is off, or the pod has not restarted since it was turned on.

5. Check the homeserver version:

   ```sh
   kubectl -n matrix exec deploy/tuwunel -- tuwunel --health-check
   ```

   Expected result: the health check connects and reports the version, exit code 0.

6. Check the Cinny web client config:

   ```sh
   curl -fsS https://chat.yornik.eu/config.json | jq '{homeserverList, allowCustomHomeservers}'
   ```

   Expected result: `homeserverList` holds `["finfra.party"]` and `allowCustomHomeservers` is `false`.

7. Check the MatrixRTC token service:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://rtc.finfra.party/healthz
   ```

   Expected result: `200`.

8. Check the MatrixRTC signalling path:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://rtc.finfra.party/rtc/validate
   ```

   Expected result: `401` from the SFU.
