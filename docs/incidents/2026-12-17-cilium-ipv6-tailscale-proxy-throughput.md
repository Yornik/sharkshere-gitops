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

The first fix did not hold. PR #853 set `ipv6.enabled: true` in the `cilium` values. After a manual helm upgrade to release revision 2, the agents on `talos-5oy-ktd` and `talos-3xg-mwx` did not come up. Their startup stalled in the Envoy endpoint-policy restoration. The operator rolled the release back to revision 1. The removal of the flag is PR #854. The helm release runs revision 1 values again.

The `Unsupported L3 protocol` drops and the bulk-transfer crawl are unresolved. Two external analysis passes run against the full evidence on 2026-12-17. Record the confirmed cause here when it is known.

HAProxy on the jump host kills every bulk response that the slow path cannot finish within its 90 s `timeout server`. This is why video streams stop mid-playback: the stream does not stall, HAProxy closes it.

## Prevention

- Check the drop metrics of a new CNI before the window closes. A fresh CNI changes what the kernel keeps and what it drops.
- The operator proxy pods run a second network stack inside the pod. Treat them as a distinct traffic class in every network change.

## Evidence

- Prometheus: `cilium_drop_count_total` with the reason `Unsupported L3 protocol`, about 2400 egress drops over all 4 agents, 2026-12-16 23:43 UTC.
- `cilium-dbg status`: `Masquerading: IPTables [IPv4: Enabled, IPv6: Disabled]`.
- HAProxy on `jump-eu-central`: server response times of 9 s to 90 s with client aborts, connect times about 15 ms.
- The same 676 KB bundle: 7 to 9 s through the public path, under 1 s pod to pod.

## Follow-up

- The hubble relay crashloops. It dials `hubble-peer` and the dial fails. This needs its own fix. Flow-level checks were not available during the diagnosis, because the relay was down.
