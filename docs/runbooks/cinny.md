# Cinny on chat.yornik.eu: deploy and operate runbook

Cinny serves the Matrix web client at `https://chat.yornik.eu`.
The browser runs Cinny as a static app and connects directly to `https://finfra.party`.
`config.json` locks the client to `finfra.party` (`allowCustomHomeservers: false`).
Voice and video calls run through the bundled Element Call widget at `/public/element-call/index.html` and `https://rtc.finfra.party`.

The Deployment runs 1 stateless nginx pod as UID 101 in namespace `cinny`.
It mounts a read-only root filesystem, a 16 Mi `/tmp` `emptyDir`, and a hashed ConfigMap (`cinny-config`) for `config.json` and `nginx.conf`.
There is no database and no PersistentVolumeClaim.

The failure mode decides the path.
Find the symptom in the decision table, then follow that section.

## Documents

| Document | What it holds |
|---|---|
| [`../styleguide.md`](../styleguide.md) | Rules for this file and manifest comments. |
| [`../tech/matrix.md`](../tech/matrix.md) | Full Matrix stack: Tuwunel, Heisenbridge, LiveKit and Cinny. |
| [`../tech/README.md`](../tech/README.md) | Traffic flow, application inventory and public surface. |
| [`livekit.md`](livekit.md) | LiveKit SFU and `lk-jwt-service` on `rtc.finfra.party`. |
| [`tuwunel.md`](tuwunel.md) | Tuwunel homeserver operations on `finfra.party`. |
| [`verification.md`](verification.md) | Claim verification log for this runbook. |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| First deploy: pod fails to start or fails probes | First boot | [A. First boot](#a-first-boot) |
| Host does not resolve, browser rejects cert, or TLSA misses | DNS, TLS and DANE | [B. DNS, TLS and DANE](#b-dns-tls-and-dane) |
| Voice or video call stays blank or fails to join | Calls and headers | [C. Calls and headers](#c-calls-and-headers) |
| Login shows wrong homeserver or needs a new setting | Config change | [D. Config changes](#d-config-changes) |
| Renovate opens a Cinny image bump | Upgrade | [E. Upgrades](#e-upgrades) |
| Remove Cinny and `chat.yornik.eu` | Decommission | [F. Undo](#f-undo) |

## Architecture

```mermaid
flowchart LR
  user(["Browser (public user)"])

  subgraph Edge["Hetzner Edge"]
    haproxy["HAProxy<br/>L4 :443, PROXY v2"]
  end

  ts{{"Tailscale mesh"}}

  subgraph Home["Home cluster"]
    traefik["Traefik (2 replicas)<br/>TLS termination (cert-manager DNS-01)<br/>cinny/security-headers (SAMEORIGIN), traefik/rate-limit"]

    subgraph ns["namespace cinny"]
      svc["Service cinny:8080<br/>chat.yornik.eu"]
      pod["Pod cinny<br/>ghcr.io/cinnyapp/cinny:v5.0.3<br/>UID 101 (nginx), readOnlyRootFilesystem<br/>/tmp emptyDir"]
      cm["ConfigMap cinny-config (hashed)<br/>config.json + nginx.conf"]
    end
  end

  subgraph MatrixHosts["Matrix hosts (same edge)"]
    hs["finfra.party<br/>Tuwunel Matrix client API<br/>(allowCustomHomeservers: false)"]
    rtc["rtc.finfra.party<br/>MatrixRTC / LiveKit calls"]
  end

  user -->|"HTTPS (static SPA +<br/>/public/element-call/)"| haproxy
  haproxy -->|"PROXY v2"| ts
  ts -->|":443"| traefik
  traefik --> svc
  svc --> pod
  cm -.-> pod
  user -->|"HTTPS (client API)"| hs
  user -->|"HTTPS (call tokens + signalling)"| rtc
```

## A. First boot

Cinny has no database and no first-boot setup screen.
The pod starts nginx directly (`nginx -g "daemon off;"`) on port 8080 as UID 101.
Bypassing `/docker-entrypoint.sh` keeps the container compatible with `readOnlyRootFilesystem: true`.

1. Wait for ArgoCD to sync and the Deployment to become Ready:

   ```console
   kubectl --context yornik-sharkshere -n cinny rollout status deploy/cinny
   ```

   Expected result: `deployment "cinny" successfully rolled out`.

2. Confirm the pod listens on `/healthz` and serves the locked `config.json`:

   ```console
   kubectl --context yornik-sharkshere -n cinny get pods
   curl -fsS https://chat.yornik.eu/config.json | jq '{homeserverList, allowCustomHomeservers}'
   ```

   Expected result: 1 pod `1/1 Running`, `homeserverList` holds `["finfra.party"]`, and `allowCustomHomeservers` is `false`.

3. If the pod hits `StartError` with empty logs, check `lastState.terminated` for a read-only mount error:

   ```console
   kubectl --context yornik-sharkshere -n cinny get pods -o jsonpath='{.items[0].status.containerStatuses[0].lastState.terminated.message}'
   ```

   Both `/app/config.json` and `/etc/nginx/nginx.conf` must exist in the image for read-only `subPath` mounts.

## B. DNS, TLS and DANE

`svc/cinny` carries ExternalDNS annotations that publish `chat.yornik.eu` as a CNAME to `jump.fedishark.eu` in Cloudflare.
`Certificate/cinny-tls` in namespace `cinny` requests the Let's Encrypt certificate via `cert-manager` (Cloudflare DNS-01).
Consolidated `cronjob/dane-updater` in namespace `external-dns` runs every 15 minutes and publishes `_443._tcp.chat.yornik.eu`.
`cronjob/caa-updater-yornik` already covers the `yornik.eu` zone.

1. Check DNS resolution on an external resolver:

   ```console
   dig @1.1.1.1 +short chat.yornik.eu
   ```

   Expected result: `jump.fedishark.eu.` and the two jump host addresses.

2. Check the TLS certificate and security headers:

   ```console
   curl -fsSI https://chat.yornik.eu/ | grep -iE '^(http/|strict-transport|x-frame-options|permissions-policy)'
   ```

   Expected result: `HTTP/2 200`, `x-frame-options: SAMEORIGIN`, and `permissions-policy` allowing `camera=(self)` and `microphone=(self)`.

3. If HTTPS serves a bad or missing certificate, check `Certificate/cinny-tls` in `cert-manager`:

   ```console
   kubectl --context yornik-sharkshere -n cinny describe certificate cinny-tls
   ```

   See [`ingress-ha.md`](ingress-ha.md#c-diagnose-a-certificate-renewal-or-tls-failure) if the DNS-01 challenge failed.

4. After HTTPS serves a valid `cert-manager` certificate, run the DANE CronJob once by hand:

   ```console
   kubectl --context yornik-sharkshere -n external-dns create job dane-updater-manual --from=cronjob/dane-updater
   kubectl --context yornik-sharkshere -n external-dns wait --for=condition=complete job/dane-updater-manual --timeout=180s
   dig @8.8.8.8 +short _443._tcp.chat.yornik.eu TLSA
   ```

   Expected result: one `3 1 1 <sha256>` record.

5. Check `security.txt` parity:

   ```console
   curl -fsS https://chat.yornik.eu/.well-known/security.txt | grep '^Canonical:'
   ```

   Expected result: `Canonical: https://chat.yornik.eu/.well-known/security.txt`.

## C. Calls and headers

Cinny embeds its bundled Element Call page from `https://chat.yornik.eu/public/element-call/index.html` inside a same-origin `<iframe>`.
That frame reads the MatrixRTC transport URL from `finfra.party` (`/_matrix/client/v1/rtc/transports`) and connects to `https://rtc.finfra.party`.

1. Verify the framing header on the bundled call page:

   ```console
   curl -fsSI https://chat.yornik.eu/public/element-call/index.html | grep -iE '^(http/|x-frame-options|permissions-policy)'
   ```

   Expected result: `HTTP/2 200` and `x-frame-options: SAMEORIGIN`.

2. If `x-frame-options` reads `DENY`, the route points at `traefik/security-headers` instead of `cinny/security-headers`.
   Restore the `cinny/security-headers` middleware reference in `manifests/cinny/ingressroute.yaml`.

3. If the call widget loads but fails to connect, check the MatrixRTC backend with [`livekit.md`](livekit.md).

## D. Config changes

`manifests/cinny/cinny-config.txt` (mounted as `config.json`) and `manifests/cinny/nginx.conf` feed the Kustomize `configMapGenerator` in `manifests/cinny/kustomization.yaml`.
Kustomize appends a content hash to `cinny-config`.
Editing either file in git changes the Deployment pod template and triggers an automatic rolling update on sync.

NOTE: Cinny v5 uses classic Matrix password login (`m.login.password`) on `finfra.party`.
Native OIDC and QR device linking are not implemented in Cinny yet.

1. Edit `manifests/cinny/cinny-config.txt` or `manifests/cinny/nginx.conf` on a branch.
2. Verify the generated ConfigMap hash matches the Deployment volume reference:

   ```console
   kubectl kustomize manifests/cinny | grep -E '(^kind:|name: cinny-config)'
   ```

   Expected result: identical `cinny-config-<hash>` name on the ConfigMap and the Deployment.

3. Open a pull request and merge it.
4. Watch the automatic rollout and verify the live config:

   ```console
   kubectl --context yornik-sharkshere -n cinny rollout status deploy/cinny
   curl -fsS https://chat.yornik.eu/config.json
   ```

## E. Upgrades

Renovate tracks `ghcr.io/cinnyapp/cinny` in `manifests/cinny/deployment.yaml`.
Patch and minor updates automerge under `renovate.json5`.
Major updates wait for a person.

1. Before merging a major update, check the upstream release notes for `config.json` schema changes and `docker-nginx.conf` route changes.
2. Check that the new image still ships `/app/config.json` and `/etc/nginx/nginx.conf` and uses UID 101 for `nginx`.
3. After the merge, verify the rollout:

   ```console
   kubectl --context yornik-sharkshere -n cinny rollout status deploy/cinny
   curl -fsSI https://chat.yornik.eu/
   ```

## F. Undo

Removing Cinny does not touch `finfra.party`, Tuwunel rooms, or user accounts.
All Matrix state lives on Tuwunel and in the browser.

1. Remove the `cinny` entry from `apps/values.yaml` and delete `manifests/cinny/`.
2. Remove `chat.yornik.eu` from `targets.tsv` in `manifests/external-dns/configmap-dane-updater-script.yaml`.
3. Remove `chat.yornik.eu` from `manifests/traefik-config/security-txt-nginx.conf` and re-run `./scripts/sign-security-txt.sh`.
4. Update the app and domain counts in `README.md`, `AGENTS.md`, `docs/tech/README.md`, `docs/tech/matrix.md`, and `docs/runbooks/verification.md`.
5. Open a pull request, merge it, and wait for ArgoCD to prune namespace `cinny`.
6. Because ExternalDNS uses `--policy=upsert-only`, delete these records in Cloudflare by hand after sync:
   `chat.yornik.eu` (CNAME), `reg-cname-chat.yornik.eu` (TXT), and `_443._tcp.chat.yornik.eu` (TLSA).
