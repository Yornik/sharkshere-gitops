# Cilium dropped IPv6 egress from the tailscale proxy pods

**Date:** 2026-12-17
**Component:** Cilium agent (`kube-system`), tailscale operator proxy pods
**Severity:** degraded service. Bulk transfers through the public domains ran at about 75 KB/s. No data loss.

## Effect

After the Cilium migration of 2026-12-16, large HTTP transfers through the tailscale operator proxies crawled:

- The jellyfin web client stayed on its splash screen. Its JavaScript bundles of about 700 KB moved at 40 to 70 KB/s.
- HAProxy on `jump-eu-central` logged server response times of 9 s to 90 s, some with client aborts. Connect times stayed at about 15 ms.
- Small requests stayed fast at every hop.
- The same bundle moved pod to pod inside the cluster in under 1 s.
- Services that do not use the proxy pods stayed fast on the tailnet.

The agent metrics showed the signature: the drop reason `Unsupported L3 protocol` counted about 2400 egress drops, spread over all 4 agents. `cilium-dbg status` reported `Masquerading: IPTables [IPv4: Enabled, IPv6: Disabled]`.

## Cause

The tailscale operator proxy pods (`ts-*` StatefulSets) run tailscaled inside the pod. tailscaled prefers IPv6 for peer and DERP traffic. The default Cilium agent does not handle IPv6 in this deployment, so it dropped that egress with the reason `Unsupported L3 protocol`. tailscaled then fell back to degraded paths, and bulk transfers crawled. Flannel had no opinion about pod IPv6 egress, so the migration exposed the gap.

## Correction

The first fix did not hold. PR #853 set `ipv6.enabled: true` in the `cilium` values. After a manual helm upgrade to release revision 2, the agents on `talos-5oy-ktd` and `talos-3xg-mwx` stalled: `ipam.mode kubernetes` blocks the agent when IPv6 is on and the Node objects carry no IPv6 pod range. The log line is `required IPv6 PodCIDR not available`. The operator rolled the release back to revision 1. The removal of the flag is PR #854. Only 2 of 4 agents stalled because the DaemonSet rolls with `maxUnavailable: 2`: the rollout stopped before it replaced the agents on the other 2 nodes.

The confirmed cause of the bulk-transfer crawl: Cilium auto-detected the base MTU from `tailscale0` (1280), because the Node InternalIP of every node is its tailnet address. The pod routes became `mtu 1230`. The tailscaled inside every `ts-*` proxy pod sends WireGuard datagrams of 1340 to 1360 bytes. Every full-size datagram split into 2 fragments. The second fragment carries no UDP port, so NAT and ISP filters dropped it. Measured on 2026-12-17: 137,638 fragmented egress packets, traefik 29 percent fast retransmits, the jellyfin pod 0.69 percent, transfers at 75 to 85 KB/s. The `Unsupported L3 protocol` drops are not the cause: they are IPv6 router solicitations of about 75 bytes each, 0 drops during a live 8.5 MB transfer.

The correction is PR #855: `MTU: 1500` in the `cilium` values, so the pod routes return to 1450 like the Flannel setup, and `devices: "enp+"`, so the agent attaches to the LAN NIC only. A first scoring run preferred a tailscale debug knob, but two facts reversed it: tailscale documents `TS_DEBUG_MTU` as a debugging knob, and the cross-node VXLAN fragments ride a LAN-direct path between the home nodes, so they cost overhead, not outages. The final calibrated decision run scored the Cilium MTU fix at 1.0. The full fix is its own change window: move the node InternalIP to the LAN subnet, then remove the explicit MTU and let the auto-detect return 1450 on its own.

HAProxy on the jump host kills every bulk response that the slow path cannot finish within its 90 s `timeout server`. This is why video streams stop mid-playback: the stream does not stall, HAProxy closes it.

## Prevention

- Check the drop metrics of a new CNI before the window closes. A fresh CNI changes what the kernel keeps and what it drops.
- The operator proxy pods run a second network stack inside the pod. Treat them as a distinct traffic class in every network change.

## Evidence

- Prometheus: `cilium_drop_count_total` with the reason `Unsupported L3 protocol`, about 2400 egress drops over all 4 agents, 2026-12-16 23:43 UTC.
- `cilium-dbg status`: `Masquerading: IPTables [IPv4: Enabled, IPv6: Disabled]`.
- HAProxy on `jump-eu-central`: server response times of 9 s to 90 s with client aborts, connect times about 15 ms.
- The same 676 KB bundle: 7 to 9 s through the public path, under 1 s pod to pod.

## Baseline before the correction, 2026-12-17 about 00:35 UTC

The operator took these measurements after a full node reboot roll, with all agents fresh on revision 1 values. The PR that carries the correction must reproduce them with the opposite result.

- A netshoot pod in `default` reported the route `default via 10.244.1.149 dev eth0 mtu 1230`. This is the wrong value that the auto-detect produced.
- The `ts-traefik` proxy pod reported `FragOKs 2045, FragFails 0, FragCreates 4090`. Every full-size datagram split into exactly 2 fragments.
- The 676 KB bundle through `https://jelly.yornik.eu` moved at 96,850 B/s in 6.99 s.
- The drop counter `Unsupported L3 protocol` stood at 910 over all agents since their start. The analysis expects this counter to continue at the same low rate after the correction, because it counts IPv6 router solicitations, not the crawl.

Acceptance after the merge:

- A netshoot pod reports `mtu 1450` on its default route.
- `FragCreates` in `ts-traefik` stops climbing during a bulk transfer.
- The same bundle moves at wire speed.
- The `Unsupported L3 protocol` rate stays at its background level.

## Follow-up

- The hubble relay crashloops. It dials `hubble-peer` and the dial fails. This needs its own fix. Flow-level checks were not available during the diagnosis, because the relay was down.
