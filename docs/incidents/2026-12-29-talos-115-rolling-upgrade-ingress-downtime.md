# Talos 1.15 rolling upgrade dropped all 23 public HTTPS monitors twice

**Date:** 2026-12-29
**Component:** traefik, tailscale, talos
**Severity:** medium

## Effect

During the rolling upgrade from Talos `v1.14.9` to `v1.15.0` (Kubernetes `v1.38.0`), all 23 public HTTPS monitors in Uptime Kuma failed simultaneously twice:

- `10:25:58Z` to `10:26:11Z`: all 23 monitors failed TLS handshakes when `talos-3xg-mwx` drained. 5 single-replica services (`fedishark.eu`, `omni.fedishark.eu`, `rtc.finfra.party`, `secrets.yornik.eu`, `www.yornik.eu`) returned HTTP `503` on the next minute check and confirmed down until `10:28:00Z` to `10:28:09Z`.
- `10:33:58Z` to `10:34:11Z`: all 23 monitors failed TLS handshakes again when `talos-5oy-ktd` drained. 3 stateful single-replica services confirmed down with HTTP `503` while their RWO volumes detached and reattached: `finfra.party` (~2 minutes, until `10:36:00Z`), `cavecafe.party` (~3 minutes, until `10:36:59Z`), and `jelly.yornik.eu` (~3 minutes, until `10:37:02Z`).
- `10:28:58Z` to `10:31:10Z`: while `talos-ako-s53` drained, 6 monitors returned HTTP `503` or `500`, and `books.yornik.eu` confirmed down for ~2 minutes.

Later the same morning, 2 routine single-replica Traefik restarts reproduced the same ingress drop outside the upgrade window: `10:49:11Z` (2 monitors dropped) and `11:09:09Z` during Traefik chart upgrade PR #949 (6 monitors dropped).

## Cause

Four factors combined during the 1-of-4 node drains:

1. **Single-replica Tailscale ingress proxy:** `ts-traefik-hcst8-0` in `tailscale` ran 1 replica on `talos-3xg-mwx`. When `talos-3xg-mwx` drained at `10:25Z`, HAProxy on both Hetzner jump nodes lost its only backend until `ts-traefik-hcst8-0` recreated on `talos-0wq-zph`.
2. **Single-replica Traefik pinned to an RWO volume:** `deploy/traefik` ran 1 replica with `maxUnavailable: 1` and `maxSurge: 0` because Traefik stored Let's Encrypt certificates in `/data/acme.json` on the `ReadWriteOnce` PVC `traefik-ssd` (`truenas-ssd`). When `talos-5oy-ktd` drained at `10:33Z`, Traefik had to stop, detach `traefik-ssd`, and start `traefik-69f98c5656-9fj7d` on `talos-ako-s53`.
3. **High CPU request packing on 3 surviving nodes:** Total cluster CPU requests were `10,763m` against `11,850m` allocatable across 3 surviving nodes (`90.8%`). During node drains, CPU requests spiked to `101.7%` on `talos-3xg-mwx` (`10:23:00Z`) and `108.3%` on `talos-5oy-ktd` (`10:31:00Z`), while actual CPU usage reached `99.8%` on `talos-3xg-mwx` (`10:29:30Z`) and `100.0%` on `talos-ako-s53` (`10:36:30Z`). CoreDNS, Cilium operator, Hubble, CNPG pods, Loki, and GitLab logged readiness and liveness probe timeouts during rescheduling.
4. **Stateful RWO detach and PDB waits:** Single-replica workloads with RWO storage (`tuwunel`, `foundry`, `jellyfin`, `grimmory`) had to wait for CSI detach and reattach before serving traffic again. All 4 CNPG Postgres clusters stayed `3/3` healthy throughout the roll.

## Correction

No manual emergency intervention was required. Omni completed the 4-node rolling upgrade in 13 minutes (`10:22Z` to `10:35:45Z`), and all 4 nodes reached `Ready` on Talos `v1.15.0` and Kubernetes `v1.38.0`.

## Prevention

Remove both single-replica ingress bottlenecks through an ordered PR stack:

1. Add a `cert-manager` `ClusterIssuer` (`letsencrypt-prod`) using Cloudflare DNS-01 (`manifests/cert-manager-config/`).
2. Issue `cert-manager` `Certificate` resources (`ECDSA` `384`, `rotationPolicy: Always`) for all 25 public hostnames before modifying any `IngressRoute`, and run a cached 15-minute `dane-updater` CronJob so TLSA `3 1 1` records follow key rotations automatically.
3. Switch all 23 TLS `IngressRoute` manifests from `tls.certResolver: letsencrypt` to `tls.secretName` (and `tls: {}` on `security-txt`), then trigger `dane-updater`.
4. Disable Traefik `persistence` (`traefik-ssd`) and `certificatesResolvers.letsencrypt`, scale `deploy/traefik` to 2 stateless replicas with `maxUnavailable: 0`, `maxSurge: 1`, a `PodDisruptionBudget` (`minAvailable: 1`), pod anti-affinity across nodes, and non-zero resource requests.
5. Expose a second Tailscale ingress proxy (`traefik-2`) through `service.additionalServices.secondary` with a `ProxyClass` (`traefik-ingress`) enforcing pod anti-affinity across nodes, then add `traefik-2` to both Hetzner HAProxy jump nodes in `sharkshere-ansible`.

## Evidence

### Node upgrade sequence and peak load

Prometheus `kube-prometheus-stack` metrics from `2026-12-29T10:15:00Z` to `2026-12-29T10:42:00Z`:

| Node | Role | Ready after reboot (UTC) | Peak CPU req % | Peak actual CPU % |
|---|---|---|---|---|
| `talos-0wq-zph` | control-plane | `10:25:07Z` | `88.0%` (`10:31:00Z`) | `91.9%` (`10:29:30Z`) |
| `talos-3xg-mwx` | control-plane | `10:28:22Z` | `101.7%` (`10:23:00Z`) | `99.8%` (`10:29:30Z`) |
| `talos-ako-s53` | control-plane | `10:31:16Z` | `86.8%` (`10:34:30Z`) | `100.0%` (`10:36:30Z`) |
| `talos-5oy-ktd` | worker | `10:35:45Z` | `108.3%` (`10:31:00Z`) | `82.4%` (`10:35:00Z`) |

### Ingress pod placement timeline

| Pod | Node | Active window (UTC) | Trigger |
|---|---|---|---|
| `traefik-69f98c5656-52wd2` | `talos-0wq-zph` | before `10:15Z` to `10:22:30Z` | Drained on `talos-0wq-zph` |
| `traefik-69f98c5656-cqdrc` | `talos-5oy-ktd` | `10:22:45Z` to `10:34:00Z` | Drained on `talos-5oy-ktd` |
| `traefik-69f98c5656-9fj7d` | `talos-ako-s53` | `10:34:15Z` to `10:49:30Z` | Post-roll restart |
| `ts-traefik-hcst8-0` | `talos-3xg-mwx` | before `10:15Z` to `10:25:58Z` | Drained on `talos-3xg-mwx` |
| `ts-traefik-hcst8-0` | `talos-0wq-zph` | `10:28:45Z` onward | Recreated after drain |

### Uptime Kuma failure windows

Error string recorded on all 23 public HTTPS monitors during both full-ingress drops (`10:25:58Z` to `10:26:11Z` and `10:33:58Z` to `10:34:11Z`):

```text
Client network socket disconnected before secure TLS connection was established
```

Confirmed `DOWN` (`status=0`) monitor intervals during the upgrade:

| Monitor | Down window (UTC) | Failed checks | Error |
|---|---|---|---|
| `fedishark.eu` | `10:26:00Z` to `10:28:00Z` | 2 | TLS disconnect, then HTTP `503` |
| `omni.fedishark.eu` | `10:26:03Z` to `10:28:03Z` | 2 | TLS disconnect, then HTTP `503` |
| `rtc.finfra.party` | `10:26:06Z` to `10:28:06Z` | 2 | TLS disconnect, then HTTP `503` |
| `secrets.yornik.eu` | `10:26:06Z` to `10:28:06Z` | 2 | TLS disconnect, then HTTP `503` |
| `www.yornik.eu` | `10:26:09Z` to `10:28:09Z` | 2 | TLS disconnect, then HTTP `503` |
| `books.yornik.eu` | `10:29:10Z` to `10:31:10Z` | 2 | HTTP `503` |
| `finfra.party` | `10:34:00Z` to `10:36:00Z` | 2 | TLS disconnect, then HTTP `503` |
| `cavecafe.party` | `10:33:59Z` to `10:36:59Z` | 3 | TLS disconnect, then HTTP `503` |
| `jelly.yornik.eu` | `10:34:02Z` to `10:37:02Z` | 3 | TLS disconnect, then HTTP `503` |

Transient Prometheus alerts fired for 1 minute each during the `talos-5oy-ktd` drain:

```text
KubeAggregatedAPIDown (10:34:00Z)
KubeClientCertificateExpiration (10:35:00Z)
```

## Follow-up

- Audit top CPU request consumers across the cluster to restore comfortable 1-of-4 drain headroom below `80%` on 3 surviving nodes.
- Delete the orphaned `traefik-ssd` PVC manually once Traefik runs stably on `cert-manager` Secrets across 2 stateless replicas.
