# Public ingress and load balancing

This document explains how public traffic reaches workloads in the sharkshere cluster. It covers the 4 routing layers, TLS certificate automation with `cert-manager`, DANE TLSA publishing, node-drain failover, and remaining single points of failure.

## Documents

| Document | Content |
|---|---|
| [`README.md`](README.md) | Full technical overview and application inventory. |
| [`../runbooks/ingress-ha.md`](../runbooks/ingress-ha.md) | Procedures to check parity, add a domain, debug TLS or DANE, and repair a proxy or jump host. |
| [`monitoring.md`](monitoring.md) | Metrics, scrape targets and alerts for the ingress path. |
| [`../incidents/2026-12-29-talos-115-rolling-upgrade-ingress-downtime.md`](../incidents/2026-12-29-talos-115-rolling-upgrade-ingress-downtime.md) | Incident write-up that drove the move to 2 stateless Traefik pods and 2 Tailscale proxies. |
| [`sharkshere-ansible/docs/tech/README.md`](https://github.com/Yornik/sharkshere-ansible/blob/main/docs/tech/README.md) | Edge host hardening, HAProxy configuration and LiveKit SFU deployment. |

## Architecture

Public HTTPS traffic passes through 4 layers. Each layer except the home uplink has at least 2 active instances.

```mermaid
flowchart LR
  Client([Internet client])
  DNS["Layer 1: Cloudflare DNS<br/>DNSSEC + CAA + DANE TLSA<br/>jump.fedishark.eu A/AAAA"]

  subgraph Edge["Layer 2: Hetzner edge (HAProxy 3.0 L4 TCP)"]
    J1["jump-eu-central (Nuremberg)<br/>:80 :443 (PROXY v2) :2222<br/>promex tailnet :8405"]
    J2["jump-eu-north (Helsinki)<br/>:80 :443 (PROXY v2) :2222<br/>promex tailnet :8405"]
  end

  subgraph Mesh["Layer 3: Tailscale mesh and ingress proxies"]
    TS1["ts-traefik (node A)<br/>traefik.hedgehog-wage.ts.net"]
    TS2["ts-traefik-secondary (node B)<br/>traefik-2.hedgehog-wage.ts.net<br/>ProxyClass traefik-ingress"]
  end

  subgraph Cluster["Layer 4: Talos cluster (4 nodes)"]
    T1["Traefik pod 1 (node C)<br/>TLS 1.3 + middleware"]
    T2["Traefik pod 2 (node D)<br/>PDB minAvailable: 1"]
    CM["cert-manager (2 replicas)<br/>Cloudflare DNS-01<br/>22 TLS Secrets"]
    Apps["Kubernetes Services<br/>and workload pods"]
  end

  Client -->|"1. Resolve"| DNS
  Client -->|"2. TCP :80 / :443"| J1
  Client -->|"2. TCP :80 / :443"| J2
  J1 -->|"Round-robin + PROXY v2"| TS1
  J1 -->|"Round-robin + PROXY v2"| TS2
  J2 -->|"Round-robin + PROXY v2"| TS1
  J2 -->|"Round-robin + PROXY v2"| TS2
  TS1 -->|"ClusterIP"| T1
  TS1 -->|"ClusterIP"| T2
  TS2 -->|"ClusterIP"| T1
  TS2 -->|"ClusterIP"| T2
  CM -.->|"Reconcile Secrets"| T1
  CM -.->|"Reconcile Secrets"| T2
  T1 --> Apps
  T2 --> Apps
```

## Layer 1: DNS, DNSSEC, CAA and DANE TLSA

Cloudflare serves all 6 public DNS zones (`fedishark.eu`, `yornik.eu`, `bokings-driessen.party`, `finfra.party`, `cavecafe.party` and `sharkwedding.men`). Every zone has DNSSEC active with a `DS` record at the registrar.

- `external-dns` reads Service annotations and publishes subdomain `CNAME` records to `jump.fedishark.eu` (TTL 3600).
- `jump.fedishark.eu` holds the IPv4 and IPv6 addresses of both Hetzner jump hosts, managed by OpenTofu in `jumpingsharks`.
- Apex domains (`yornik.eu`, `fedishark.eu`, `bokings-driessen.party`, `finfra.party`, `cavecafe.party`, `sharkwedding.men`) and `plan.sharkwedding.men` use direct `A` and `AAAA` records from `manifests/external-dns/dns-records.yaml`. Direct records prevent Cloudflare CNAME flattening conflicts with DANE TLSA.
- Per-zone `cronjob/caa-updater-*` jobs publish `0 issue "letsencrypt.org"` and `0 issuewild ";"` records weekly. Each job fails if public resolvers return a wider CAA policy.
- A single consolidated `cronjob/dane-updater` in namespace `external-dns` runs every 15 minutes (`*/15 * * * *`). It reads all 25 public hostnames from `ConfigMap/dane-updater-script` (`targets.tsv`), connects over TLS to compute the SPKI SHA-256 hash for each host, and updates `_443._tcp.<host>` `TLSA 3 1 1` in Cloudflare.
- `dane-updater` stores the last confirmed SPKI hash per host in `ConfigMap/dane-updater-cache`. When no certificate key changed, the job makes 0 Cloudflare API writes. Its Role grants only `get` and `patch` on `ConfigMap/dane-updater-cache` in namespace `external-dns`.

## Layer 2: Edge HAProxy on Hetzner

Two Hetzner Cloud servers run Debian 13 with HAProxy 3.0 managed by `sharkshere-ansible`:

| Host | Location | Public IPv4 | Tailnet IPv4 | Role |
|---|---|---|---|---|
| `jump-eu-central` | Nuremberg | `78.47.240.158` | `100.67.71.2` | HAProxy L4 (`:80`, `:443`, `:2222`), promex (`:8405`), LiveKit SFU |
| `jump-eu-north` | Helsinki | `77.42.94.152` | `100.81.146.5` | HAProxy L4 (`:80`, `:443`, `:2222`), promex (`:8405`) |

Both hosts run the same HAProxy configuration:

- Frontends bind `0.0.0.0` and `[::]` on TCP `:80`, `:443` and `:2222` in L4 TCP mode. HAProxy does not hold TLS private keys and does not inspect HTTP traffic.
- Backend `traefik_https` uses `balance roundrobin` across `traefik.hedgehog-wage.ts.net:443` and `traefik-2.hedgehog-wage.ts.net:443` with `send-proxy-v2` so Traefik receives the real client IP address.
- Backend `traefik_http` uses `balance roundrobin` across both proxies on `:80`. Traefik redirects all port 80 traffic to HTTPS.
- Both Traefik backends set `default-server init-addr last,libc,none inter 2s fall 2 rise 2 on-marked-down shutdown-sessions`. HAProxy starts even if a tailnet name does not resolve yet. It marks a failed proxy down in 4 seconds, drops stale TCP sessions on failover, and restores a healthy proxy in 4 seconds.
- Backend `gitlab_shell` forwards `:2222` to `gitlab-shell.hedgehog-wage.ts.net:22`.
- Frontend `prometheus` uses the built-in `prometheus-exporter` (`USE_PROMEX=1`) of HAProxy 3.0 on `{{ tailscale_ip }}:8405`. It binds to the tailnet address only. A systemd drop-in (`/etc/systemd/system/haproxy.service.d/tailscale.conf`) orders `haproxy.service` after `tailscaled.service` with `RestartSec=5`.

## Layer 3: Tailscale mesh and ingress proxies

The `tailscale-operator` in namespace `tailscale` exposes two ClusterIP Services from namespace `traefik` onto the tailnet:

| Kubernetes Service | Tailnet hostname | StatefulSet | Anti-affinity |
|---|---|---|---|
| `traefik/traefik` | `traefik.hedgehog-wage.ts.net` | `ts-traefik-*` | Base proxy |
| `traefik/traefik-secondary` | `traefik-2.hedgehog-wage.ts.net` | `ts-traefik-secondary-*` | `ProxyClass/traefik-ingress` |

`Service/traefik-secondary` comes from `service.additionalServices.secondary` in the `traefik` Helm values in `apps/values.yaml`. It references `ProxyClass/traefik-ingress` (`manifests/tailscale/proxyclass-traefik-ingress.yaml`), which enforces required `podAntiAffinity` across `kubernetes.io/hostname` on labels `tailscale.com/parent-resource-ns: traefik` and `tailscale.com/parent-resource-type: svc`.

Each proxy pod runs kernel-mode WireGuard with direct peer connections to both jump hosts. Because the proxy performs SNAT into the cluster pod CIDR (`10.244.0.0/16`), Traefik trusts `10.244.0.0/16` and `100.64.0.0/10` for `proxyProtocol` and `forwardedHeaders`.

NOTE: Tailnet Lock is active on the tailnet. Any new Tailscale ingress or egress proxy pod joins locked out until a trusted signer signs its node key with `tailscale lock sign`.

## Layer 4: Stateless Traefik and `cert-manager`

Traefik runs as a 2-replica stateless Deployment in namespace `traefik` (`persistence.enabled: false`). It no longer holds `/data/acme.json` or an RWO PVC.

| Setting | Value | Reason |
|---|---|---|
| `deployment.replicas` | `2` | Survives 1 pod crash, chart rollout or node drain. |
| `affinity.podAntiAffinity` | Required on `kubernetes.io/hostname` | Keeps both Traefik pods on distinct Talos nodes. |
| `podDisruptionBudget.minAvailable` | `1` | Blocks a drain from evicting the last Ready Traefik pod. |
| `updateStrategy.rollingUpdate` | `maxUnavailable: 0`, `maxSurge: 1` | Starts the replacement pod before stopping an old pod. |
| `resources` | `50m` / `128Mi` request, `256Mi` limit | Lifts Traefik out of BestEffort QoS during drain CPU spikes. |
| `TLSOption/default` | TLS 1.3 minimum, `sniStrict: true`, `disableSessionTickets: true` | Rejects TLS 1.2 and unknown SNI names at handshake. |

`cert-manager` runs 2 controller replicas (leader-elected) in namespace `cert-manager`. `ClusterIssuer/letsencrypt-prod` (`manifests/cert-manager-config/clusterissuer-letsencrypt-prod.yaml`) solves ACME challenges with Cloudflare DNS-01 using SOPS-encrypted API credentials (`Secret/cloudflare-dns01-credentials`).

- 22 `Certificate` resources across application namespaces cover all 25 public HTTPS hostnames (`yornik.eu`, `fedishark.eu` and `bokings-driessen.party` include their `www.` SAN).
- Every `Certificate` requests an ECDSA P-384 key with `rotationPolicy: Always`.
- `cert-manager` writes each renewed certificate to its Kubernetes TLS `Secret`. Both Traefik pods watch the Kubernetes API and hot-reload the updated `Secret` without a restart.
- `dane-updater` detects the new SPKI SHA-256 hash on its next 15-minute tick and updates the Cloudflare `TLSA` record.

WARNING: `manifests/argocd-config/ingressroute.yaml` matches `Host(\`argocd.fedishark.eu\`) && Path(\`/api/webhook\`)` only. Do not widen that rule to the whole host, or the ArgoCD UI and API return to the public internet.

## Failover during a Talos node drain

When Talos drains 1 node for an OS upgrade, up to 1 Tailscale ingress proxy and 1 Traefik pod sit on that node. The surviving proxy and Traefik pod continue serving public traffic.

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant H as HAProxy (2 jump hosts)
  participant P1 as ts-traefik (draining node)
  participant P2 as ts-traefik-secondary (other node)
  participant T as Traefik (2 pods, PDB minAvailable 1)

  Note over P1,T: Talos cordons and drains 1 node
  T-->>T: PDB keeps at least 1 Traefik pod Ready
  P1--xP1: Proxy pod terminates
  H->>P1: TCP health check (every 2s)
  P1--xH: Check fails x2 (4s)
  Note over H: Mark traefik DOWN and shutdown-sessions
  C->>H: HTTPS request
  H->>P2: Forward with PROXY v2 (100% of traffic)
  P2->>T: Route via ClusterIP to Ready Traefik pod
  T-->>C: TLS 1.3 response (200 OK)
  Note over P1: Drained node rejoins and ts-traefik starts
  H->>P1: TCP health check passes x2 (4s)
  Note over H: Restore round-robin across both proxies
```

## Failure modes and remaining single points of failure

| Failure scenario | User impact | Recovery path |
|---|---|---|
| 1 Talos node drained or rebooted | 0 to 4 seconds for sessions on the evicted proxy. | HAProxy marks the evicted proxy down in 4s and routes to the other proxy. |
| 1 Traefik pod crashes or updates | 0 seconds. | Kubernetes Service endpoints drop the unready pod; PDB guards the surviving pod. |
| 1 Hetzner jump host offline | Client falls back to the second jump host IP from DNS. | Rebuild or restart the host with `jumpingsharks` and `sharkshere-ansible`. |
| Home ISP uplink or power loss | Complete public outage (remaining SPOF). | External Uptime Kuma on host `hermes` detects and alerts. |
| `gitlab-shell` proxy down | Git-over-SSH on `:2222` pauses during its node drain. | Single proxy restarts on another node; HTTPS git stays online. |
| `jump-eu-central` LiveKit SFU down | MatrixRTC call media stops (single host). | Restart `livekit.service` on `jump-eu-central`; text chat stays online. |

## Tailnet-only interfaces

Admin interfaces (ArgoCD UI, Grafana, Alertmanager, Vaultwarden admin, TrueNAS UI, Shelfmark, ARTEX, PancakeSlicer and media managers) do not use HAProxy or Traefik. Tailscale `Ingress` objects create per-app proxy pods that terminate TLS with a `ts.net` certificate and serve tailnet devices only. See [`../runbooks/tailnet-only-admin-uis.md`](../runbooks/tailnet-only-admin-uis.md).
