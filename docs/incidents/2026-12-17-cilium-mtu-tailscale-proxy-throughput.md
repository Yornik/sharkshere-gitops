# Cilium took the node MTU from tailscale0 and the proxy pods fragmented

**Date:** 2026-12-17
**Component:** Cilium agent (`kube-system`), tailscale operator proxy pods
**Severity:** degraded service. Bulk transfers through the public domains ran at about 75 to 97 KB/s. No data loss.

## Effect

After the Cilium migration of 2026-12-16, large HTTP transfers through the tailscale operator proxies crawled:

- The jellyfin web client stayed on its splash screen. Its JavaScript bundle of 676 KB moved at 75 to 97 KB/s through the public path.
- HAProxy on `jump-eu-central` logged server response times up to 90 s, some with client aborts. Connect times stayed at about 15 ms.
- Small requests stayed fast at every hop.
- The same bundle moved pod to pod inside the cluster in under 1 s.
- Services that do not use the proxy pods stayed fast on the tailnet.

HAProxy on the jump host kills every bulk response that the slow path cannot finish within its 90 s `timeout server`. This is why video streams stopped mid-playback: the stream did not stall, HAProxy closed it.

## Cause

Cilium auto-detected the base MTU from `tailscale0` (1280), because the InternalIP of every Node object is its tailnet address. The pod routes became `mtu 1230`. The tailscaled inside every `ts-*` proxy pod sends WireGuard datagrams of 1340 to 1360 bytes. Every full-size datagram split into 2 IPv4 fragments. The second fragment carries no UDP port, so NAT and ISP filters on the WAN path dropped it. The receiving TCP stack retransmitted on the loss, and bulk transfers crawled.

Flannel never showed this, because it built its tunnel on the default-route NIC, the LAN at 1500, so the pods ran with route MTU 1450 and the datagrams fit whole.

Two external analysis passes confirmed this from live counters on 2026-12-17: 137,638 fragmented egress packets on one agent (cilium-dbg bpf metrics list, Fragmented packet EGRESS), 29 percent fast retransmits in the traefik pod TCP counters, 0.69 percent in the jellyfin pod, and `FragCreates == 2 * FragOKs` in the `ts-traefik` proxy pod.

Ruled out: the drop reason `Unsupported L3 protocol` counted about 2400 egress drops over all agents, but the drops are IPv6 router solicitations of about 75 bytes each. A live monitor capture showed 0 such drops during an 8.5 MB transfer. They are background noise of an IPv4-only cluster.

Ruled out: the first hypothesis, that the agent dropped pod IPv6 egress and forced tailscaled onto degraded paths. PR #853 acted on it and failed. The Correction section records why.

## Correction

The first fix did not hold. PR #853 set `ipv6.enabled: true` in the `cilium` values. After a manual helm upgrade to release revision 2, the agents on `talos-5oy-ktd` and `talos-3xg-mwx` stalled: `ipam.mode kubernetes` blocks the agent when IPv6 is on and the Node objects carry no IPv6 pod range. The log line is `required IPv6 PodCIDR not available`. The operator rolled the release back to revision 1. The removal of the flag is PR #854. Only 2 of 4 agents stalled because the DaemonSet rolls with `maxUnavailable: 2`: the rollout stopped before it replaced the agents on the other 2 nodes.

The confirmed correction is PR #855: `MTU: 1500` in the `cilium` values, so the pod routes return to the same route MTU of 1450 as the Flannel setup, and `devices: "enp+"`, so the agent attaches its host eBPF to the LAN NIC only. All 4 nodes use enp3s0; the host firewall, BPF NodePort and socketLB are off, so nothing needs the overlay interfaces attached. A tailscale debug knob (`TS_DEBUG_MTU`) was considered and rejected: tailscale documents it as a debugging knob, not a production contract.

PR #856 adds `rollOutCiliumPods: true`. Without it, the chart leaves a values change in the ConfigMap and the running agents keep the old configuration. With it, the chart adds a config checksum to the DaemonSet and any future values change rolls the agents on its own.

Rollout procedure for the correction:

1. ArgoCD applies the values. With `rollOutCiliumPods: true`, the agents roll node by node. Established connections survive the roll; the agents keep the datapath up.
2. After the agents report 4/4 ready, restart each `ts-*` StatefulSet in the `tailscale` namespace, one at a time. Existing pods keep their old `mtu 1230` route until they are recreated. Each proxy is down for about 10 to 30 s.
3. Run the acceptance list below.

The full fix is its own change window: move the node InternalIP to the LAN subnet (kubelet `nodeIP` validSubnets 192.168.1.0/24), then remove the explicit MTU and let the auto-detect pick enp3s0 on its own. Cross-node VXLAN then runs over the LAN like Flannel did, instead of over the tailnet.

## Prevention

- Check the route MTU of a debug pod after any CNI change. The auto-detect reads the device that carries the Node InternalIP.
- Keep `rollOutCiliumPods: true`, so a values change always reaches the agents.
- The operator proxy pods run a second network stack inside the pod. Treat them as a distinct traffic class in every network change.

## Evidence

- `cilium-dbg status --verbose` on `talos-ako-s53`: `job-mtu-updater [OK] MTU updated (1280)`.
- `ip route` inside `ts-traefik-hcst8-0`: `default via 10.244.1.149 dev eth0 mtu 1230`.
- `cilium-dbg bpf metrics list` on the agent of `talos-ako-s53`: `Fragmented packet EGRESS = 137,638 pkts / 92,222,832 bytes`.
- `/proc/net/snmp` in `ts-traefik-hcst8-0`: `FragOKs=67818, FragCreates=135636` at the first analysis pass; `FragCreates == 2 * FragOKs`.
- `/proc/net/snmp` in `traefik-559b7b5f9d-vpt2v`: `TCPFastRetrans 27407 of 94500 data segments` (29 percent); in the jellyfin pod 535 of 77303 (0.69 percent).
- HAProxy on `jump-eu-central`: server response times of 9 s to 90 s, connect times about 15 ms.
- The same 676 KB bundle: 7 to 9 s through the public path, under 1 s pod to pod.

## Baseline before the correction, 2026-12-17 about 00:35 UTC

The operator took these measurements after a full node reboot roll, with all agents fresh on revision 1 values. The PR that carries the correction must reproduce them with the opposite result.

- A netshoot pod in `default` reported the route `default via 10.244.1.149 dev eth0 mtu 1230`. This is the wrong value that the auto-detect produced.
- The `ts-traefik` proxy pod reported `FragOKs 2045, FragFails 0, FragCreates 4090`. Every full-size datagram split into exactly 2 fragments.
- The 676 KB bundle through `https://jelly.yornik.eu` moved at 96,850 B/s in 6.99 s.
- The drop counter `Unsupported L3 protocol` stood at 910 over all agents since their start. The analysis expects this counter to continue at the same low rate after the correction, because it counts IPv6 router solicitations, not the crawl.

Acceptance after the rollout, measured 2026-12-17 about 00:33 UTC:

- A netshoot pod reports `default via 10.244.x.y dev eth0 mtu 1450`. The route moved from 1230 to 1450.
- The 676 KB bundle through `https://jelly.yornik.eu` moved at 1,454,265 B/s in 0.465 s. The baseline before the correction was 96,850 B/s in 6.99 s. The transfer runs 15 times faster.
- `FragCreates` in `ts-traefik-hcst8-0` stayed at 10498 across the whole bundle fetch: delta 0. The fragmentation mechanism is gone. The baseline counter climbed with exactly 2 fragments per full-size datagram.
- The `ts-*` proxy restart pass from the rollout procedure was not needed: the agents rewrite the routes of existing pods at their startup, so the running proxies took the 1450 routes on their own.
- The drop counter `Unsupported L3 protocol` stood at 1256 over all agents about 28 minutes after the agent roll. The baseline was 910 over a similar window. The background rate is unchanged, as predicted: the drops count IPv6 router solicitations, not the crawl.
- Cross-node traffic rides the VXLAN path at the 1500 outer size over the LAN-direct tailnet underlay; the bundle fetch crosses it at full speed.

## Follow-up

- 2026-12-17, about 00:25 UTC: ArgoCD reported the `cilium` Application as Synced while the helm release kept the old values, three checks in a row. The git state was ahead; the comparison was stale. The operator restarted the `argocd-application-controller` StatefulSet and the `argocd-repo-server` Deployment by hand. These are cluster-only actions and this line records them. The render cache rebuild was the working theory: the repo-server caches chart renders, and a stale render makes the controller compare against the old manifests.
- PR #857 sets `maxUnavailable: 1` for the agent DaemonSet. The chart default of 2 rolls half of this 4-node cluster at once; the IPv6 detour showed the blast radius of that.
- The hubble relay crashloops. It dials `hubble-peer` and the dial fails. This needs its own fix. Flow-level checks were not available during the diagnosis, because the relay was down.
- The node InternalIP change and the removal of the explicit MTU are the full fix. Plan them as one change window.
- The kube-proxy replacement PR needs `socketLB.hostNamespaceOnly: true`, per the tailscale operator CNI note.
