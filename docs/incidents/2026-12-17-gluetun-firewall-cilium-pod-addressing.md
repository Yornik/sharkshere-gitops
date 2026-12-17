# The Cilium pod addressing changed what the gluetun firewall auto-detects, and the qBittorrent WebUI went dark

**Date:** 2026-12-17
**Component:** gluetun init container (qBittorrent), Cilium pod addressing, manifests/qbittorrent
**Severity:** degraded service. The qBittorrent WebUI answered 502 on the tailnet host, the container restarted on liveness failures every ~2.5 minutes, and the *arr apps could not reach the API. The download client itself kept running. No data loss.

## Effect

After the Cilium migration of 2026-12-16, the qBittorrent pod never became Ready:

- `https://qbittorrent.hedgehog-wage.ts.net` answered 502. The tailscale ingress proxy logged `dial tcp 10.107.81.85:8080: connect: connection refused` because the Service had no ready endpoints.
- The readiness probe failed with `Get "http://10.244.1.82:8080/": context deadline exceeded`. The liveness probe failed the same way and restarted the container about every 2.5 minutes.
- The WebUI itself was healthy the whole time: it served HTTP 200 on `127.0.0.1:8080`, `[::1]:8080` and `10.244.1.82:8080` from inside the pod.
- The window notes of 2026-12-16 recorded this pod as "probe-vs-tun0 cosmetic". That label was wrong. The pod was broken from its first start under Cilium, and this incident is the correction of that record.

## Cause

At startup, gluetun reads the link-scoped routes on `eth0` to detect the local subnet, and writes an iptables rule that accepts inbound traffic from that subnet on `eth0`.

Under Flannel, `eth0` carried the pod address as a /24 (`10.244.x.y/24`). Gluetun detected `10.244.x.0/24` as the local ipnet and accepted all inbound traffic on `eth0`. Port 8080 was open by side effect. This held for 309 days.

Under Cilium, `eth0` carries a /32 address (`10.244.1.82/32`) and a /32 link route to the `cilium_host` gateway (`10.244.1.149 dev eth0 scope link`). Gluetun logged:

```text
INFO [routing] local ipnet found: 10.244.1.149/32
```

and wrote `-A INPUT -d 10.244.1.149/32 -i eth0 -j ACCEPT`. No inbound packet ever carries the destination `10.244.1.149`; the rule matched zero packets. Every TCP SYN to port 8080 - from the kubelet probe, the tailscale proxy, Sonarr or Radarr - fell through to `Chain INPUT (policy DROP)` and timed out. `FIREWALL_INPUT_PORTS` only listed `8888`, so port 8080 never had its own rule.

Cilium itself is not at fault: the agent delivered the probe SYNs into the pod with zero drops, and the cilium-dbg monitor showed the retransmissions entering the pod with no reply.

## Correction

PR #859 sets `FIREWALL_INPUT_PORTS` to `8080,8888` in the gluetun init container. The firewall then opens port 8080 on `eth0` by rule, and the kubelet probe, the tailscale proxy and the *arr apps reach the WebUI again.

A rollout restart alone did not help (tried at 00:42:36 UTC): the fresh pod rebuilt the same firewall.

The fix is not an exec-based probe. The httpGet probe tells the truth - port 8080 is genuinely unreachable from outside the pod. An exec probe against localhost would mark a broken pod as Ready and hide the outage from the Service endpoints while the tailnet host and the *arr apps kept failing.

## Prevention

- A CNI migration changes pod addressing, and any component that derives rules from the addressing inherits the change. Gluetun derives its firewall from the routes on `eth0`; under Flannel it saw a /24, under Cilium a /32. After a CNI change, audit every workload that runs a tunnel sidecar, and list its serving ports explicitly.
- A probe failure after an infrastructure change deserves a root cause, not a label. The "cosmetic" note from the window hid a real outage behind a half-understood symptom.
- The liveness probe restarting a healthy app every 2.5 minutes is its own signal: probe failures that repeat with no crash log mean the path is blocked, not the process.

## Evidence

- `kubectl -n jellyfin exec qbittorrent-b5f75fcf8-6l5xk -c gluetun -- ip route`: `10.244.1.149 dev eth0 scope link`, address `10.244.1.82/32`.
- gluetun startup log: `INFO [routing] local ipnet found: 10.244.1.149/32`.
- `iptables -nvL INPUT` in the gluetun container: the `-d 10.244.1.149/32` accept rule at 0 packets, the DROP policy counter climbing 82 to 203 packets during an 11-second watch.
- Cross-pod A/B from `prowlarr-9d74cb48b-npcl5`: `http://10.244.1.82:8888/` answered HTTP 400 at once and incremented the 8888 rule counter; `http://10.244.1.82:8080/` timed out after 3 s.
- `cilium-dbg monitor --related-to 2569 -t drop -t trace` on the agent of `talos-ako-s53`: zero Cilium drops; the probe SYNs entered the pod and retransmitted with no reply.
- Inside the pod: `netstat -tlnp` shows `:::8080`; curl to `127.0.0.1:8080`, `[::1]:8080` and `10.244.1.82:8080` all return HTTP 200.
- Event on the pod: `Readiness probe failed: Get "http://10.244.1.82:8080/": context deadline exceeded`; later the same for liveness, with container restarts.

## Follow-up

- MeTube uses `service/qbittorrent-proxy` (port 8888) through the same firewall; it shares this pod. Its path stays open because 8888 is listed.
- The two Flannel-era comments in `manifests/qbittorrent/` were updated by the same PR.
