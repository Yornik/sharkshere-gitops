# Shelfmark: book search, request and download runbook

Shelfmark serves the book search and request interface at
`https://shelfmark.hedgehog-wage.ts.net`. The pod runs `shelfmark-lite`
as UID 1000 in namespace `jellyfin` with `readOnlyRootFilesystem: true`.
It uses FlareSolverr for Cloudflare solves, Prowlarr for indexers and
qBittorrent for book torrents, then pushes ebooks to Grimmory over HTTP.

The failure mode decides the path. Find yours in the decision table,
then follow that section.

## Documents

| Document | What it holds |
|---|---|
| [`../styleguide.md`](../styleguide.md) | Rules for this file and comments. |
| [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) | Proxy device model, signing and curl checks. |
| [`seerr-sonarr.md`](seerr-sonarr.md) | Prowlarr, FlareSolverr and qBittorrent setup in `jellyfin`. |
| [`grimmory.md`](grimmory.md) | Grimmory library target and Send to Kindle setup. |
| [`../tech/books.md`](../tech/books.md) | Books stack: Shelfmark pipeline, metadata providers, storage and MariaDB backups. |
| [`verification.md`](verification.md) | Claim verification log for this runbook. |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| Web UI is unreachable after merge | Proxy device blocked by Tailnet Lock | [A. Devices and signing](#a-devices-and-signing) |
| Search, torrent or Grimmory upload fails | Missing UI credentials or API key | [B. First-run setup](#b-first-run-setup) |
| Direct Download returns 403 or hangs | FlareSolverr unavailable or starved | [C. Bypasser and downloads](#c-bypasser-and-downloads) |
| Torrent finishes in qBittorrent but fails to import | Path mismatch or category drift | [D. qBittorrent wiring](#d-qbittorrent-wiring) |
| Settings or local accounts are lost | Config volume issue | [E. Restore](#e-restore) |

## Architecture

```mermaid
flowchart TB
  TailUser([Tailnet device])
  TSProxy["Tailscale Ingress proxy - shelfmark.hedgehog-wage.ts.net - tag:k8s"]

  subgraph NS["Namespace jellyfin"]
    SvcShelfmark["Service shelfmark:8084"]
    PodShelfmark["Pod shelfmark - shelfmark-lite:v1.8.0 - UID 1000"]
    PVCConfig[("PVC shelfmark-config-ssd - truenas-ssd RWO")]
    PVCBooks[("PVC books-downloads-ssd - truenas-ssd RWX")]
    SvcProwlarr["Service prowlarr:9696 - Prowlarr"]
    SvcFlare["Service flaresolverr:8191 - FlareSolverr"]
    SvcQbit["Service qbittorrent:8080 - qBittorrent"]
    subgraph QbitPod["Pod qbittorrent"]
      Qbit["qBittorrent - UID 1000"]
      Gluetun["gluetun sidecar - Mullvad WireGuard"]
    end
  end

  subgraph NSG["Namespace grimmory"]
    SvcGrimmory["Service grimmory.grimmory.svc.cluster.local:6060 - BookDrop API"]
  end

  TailUser -->|"HTTPS"| TSProxy
  TSProxy --> SvcShelfmark
  SvcShelfmark --> PodShelfmark
  PodShelfmark -->|"mount /config"| PVCConfig
  PodShelfmark -->|"mount /books - read torrents, audiobook output"| PVCBooks
  PodShelfmark -->|"indexers"| SvcProwlarr
  PodShelfmark -->|"Cloudflare solves from home address"| SvcFlare
  PodShelfmark -->|"queue book torrents - category books, save path /books"| SvcQbit
  SvcQbit --> Qbit
  Qbit -.->|"torrent traffic via VPN"| Gluetun
  Qbit -->|"mount /books - write torrent downloads"| PVCBooks
  PodShelfmark -->|"HTTP upload ebooks"| SvcGrimmory
```

## Before you merge

`ingress-tailnet.yaml` uses `tag:k8s`, so no Tailscale console changes
are necessary before merging. Adding the `/books` mount to
`manifests/qbittorrent/deployment.yaml` restarts `deploy/qbittorrent`
once on merge. That interrupts the gluetun proxy of MeTube and stops
Sonarr and Radarr torrent downloads for about 1 minute.

## A. Devices and signing

The Tailscale Ingress creates proxy device `shelfmark` on the tailnet
with `tag:k8s`. Tailnet Lock blocks it until a trusted key signs it.

1. Watch the rollout in namespace `jellyfin`:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin rollout status deploy/qbittorrent deploy/shelfmark
   ```

   Expected result: both deployments report `successfully rolled out`.

2. List locked-out tailnet devices on a host with a signing key:

   ```sh
   sudo tailscale lock status
   ```

   Expected result: `shelfmark` appears under unsigned nodes until signed.

3. Sign the `shelfmark` node key:

   ```sh
   sudo tailscale lock sign nodekey:<key>
   ```

   Expected result: `tailscale lock status` no longer lists `shelfmark`.

4. Check the device name and HTTP health:

   ```sh
   tailscale status | grep shelfmark
   curl -fsS https://shelfmark.hedgehog-wage.ts.net/api/health
   ```

   Expected result: `tailscale status` shows `shelfmark` online and
   `/api/health` returns status 200.

## B. First-run setup

`manifests/shelfmark/deployment.yaml` sets the internal service URLs as
defaults. Enter the credentials once in the Settings UI so they persist
on `shelfmark-config-ssd`.

1. Open `https://shelfmark.hedgehog-wage.ts.net`.
2. Under **Settings**, open **Security** and create a local admin
   account under **Users** before switching authentication from None to
   Local.
3. Under **Prowlarr**, paste the Prowlarr API key (read from
   `https://prowlarr.hedgehog-wage.ts.net` under **Settings**,
   **General**) and test the connection to `http://prowlarr:9696`.
4. Under **Download Clients**, enter your qBittorrent WebUI username and
   password and test the connection to `http://qbittorrent:8080`.
5. Under **Output** (Grimmory), enter a Grimmory account username and
   password and test the connection to
   `http://grimmory.grimmory.svc.cluster.local:6060`.

NOTE: Do not set `AUTH_METHOD=builtin` in `deployment.yaml` before a
local admin account exists. Shelfmark locks out all requests when you
force Local auth with no admin user.

## C. Bypasser and downloads

`shelfmark-lite` delegates Cloudflare challenges to
`http://flaresolverr:8191` in namespace `jellyfin`. Direct Downloads
and FlareSolverr solves leave from the home address; only qBittorrent
torrents leave through gluetun.

1. Check that Shelfmark reaches FlareSolverr from inside the pod:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin exec deploy/shelfmark -- \
     /app/.venv/bin/python -c "import urllib.request; print(urllib.request.urlopen('http://flaresolverr:8191/health').read().decode())"
   ```

   Expected result: JSON output with `"status": "ok"`.

2. Check Shelfmark logs if a Direct Download fails:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin logs deploy/shelfmark --tail=100
   ```

   Expected result: recent request lines show the failing indexer or
   bypasser status.

## D. qBittorrent wiring

Both `qbittorrent` and `shelfmark` run as UID/GID 1000 and mount the
shared `ReadWriteMany` PVC `books-downloads-ssd` at `/books`.
`qbittorrent` owns `books-downloads-ssd`. Shelfmark sets
`QBITTORRENT_CATEGORY=books` and `QBITTORRENT_DOWNLOAD_DIR=/books`.

1. Confirm both pods mount `books-downloads-ssd`:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin describe pvc books-downloads-ssd
   ```

   Expected result: `Used By:` lists both the `qbittorrent` pod and the
   `shelfmark` pod.

2. If qBittorrent moves completed `books` torrents outside `/books`,
   check **Settings**, **Downloads** in Shelfmark and **Options**,
   **Downloads** in qBittorrent so the `books` category saves to `/books`.

## E. Restore

`shelfmark-config-ssd` sits on `truenas-ssd` under NAS ZFS snapshots.
`books-downloads-ssd` is staging storage; finished ebooks live in
Grimmory.

WARNING: Do not delete `shelfmark-config-ssd` or `books-downloads-ssd`
by hand. `truenas-ssd` uses `reclaimPolicy: Delete`, so deleting a PVC
destroys its TrueNAS volume.

1. Scale Shelfmark to 0 before restoring `/config` from a TrueNAS ZFS
   snapshot:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin scale deploy/shelfmark --replicas=0
   ```

   Expected result: `deploy/shelfmark` shows 0 ready replicas.

2. Restore the `shelfmark-config-ssd` dataset files from the NAS snapshot.
3. Scale Shelfmark back to 1:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin scale deploy/shelfmark --replicas=1
   ```

   Expected result: `deploy/shelfmark` reports 1 ready replica.

## How to rotate secrets

`manifests/shelfmark/secret.enc.yaml` holds `SHELFMARK_API_KEY`. Requests
carrying `Authorization: Bearer <key>` or `X-Api-Key: <key>` run as the
first local admin user.

1. Rotate the key directly in the encrypted file with `sops set`:

   ```sh
   sops set manifests/shelfmark/secret.enc.yaml '["stringData"]["SHELFMARK_API_KEY"]' "\"$(openssl rand -hex 32)\""
   ```

2. Commit and merge the pull request, then wait for ArgoCD to sync
   `shelfmark`.
3. Restart `deploy/shelfmark` so the pod reads the new key:

   ```sh
   kubectl --context yornik-sharkshere -n jellyfin rollout restart deploy/shelfmark
   ```

   Expected result: old keys return status 401 and the new key passes
   `GET /api/status`.

## How to undo

WARNING: Removing `shelfmark` from `apps/values.yaml` makes ArgoCD
delete `shelfmark-config-ssd` because the Application carries
`resources-finalizer.argocd.argoproj.io`, even with `Prune=false`. Back up
`/config` before removing `shelfmark`. `books-downloads-ssd` stays intact
because `qbittorrent` owns it.

1. Remove `shelfmark` from `apps/values.yaml` and delete
   `manifests/shelfmark/`.
2. Remove the `books` volume and mount from
   `manifests/qbittorrent/deployment.yaml` (and remove
   `manifests/qbittorrent/pvc-books-downloads.yaml` if you no longer want
   the shared staging volume).
3. Remove doc references in `docs/tech/README.md`,
   `docs/runbooks/tailnet-only-admin-uis.md` and
   `docs/runbooks/verification.md`.
4. Merge the pull request and remove the `shelfmark` device in the
   Tailscale admin console.
