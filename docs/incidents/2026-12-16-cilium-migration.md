# The Flannel to Cilium migration window, and every action git cannot express

**Date:** 2026-12-16 to 2026-12-17
**Component:** cluster CNI, Omni, helm release `cilium`, ArgoCD, workloads
**Severity:** planned maintenance window with an unplanned follow-up incident. The migration itself succeeded. The follow-up incidents are recorded in their own documents; this file lists the window actions that git cannot express.

## What git expresses

- PR #849: the ArgoCD Application for Cilium, the values, the project source repos, the runbook.
- PR #853 and revert PR #854: the IPv6 detour.
- PR #855, #856, #857: the MTU correction, the rollout flag, the one-node-at-a-time pacing.
- PR #858: the acceptance results and the fail2ban download incident.
- PR #859: the gluetun firewall correction and its incident record.
- The CNI row in `docs/tech/README.md` records the enforcement date.

## Actions git cannot express

Cluster-only and physical actions, in order. Each entry names the actor.

1. **CNPG hibernation.** `kubectl cnpg hibernate on` for `gitlab-pg`, `openproject-pg`, `shared-pg`, `soiree-pg` in their namespaces. All four clusters drained to zero pods. Operator: Hermes.
2. **Omni authentication.** The stored talosconfig keys had expired. The user approved a new public key through the Omni web flow. CLI reads of the machine config were refused (`PermissionDenied`, sensitive resource `MachineConfigs.config.talos.dev`). The user pasted the live machine config from the Omni cluster page instead. Actor: the user, after Hermes hit the permission wall.
3. **Omni config patch.** `500-disable-default-cni` applied in Omni, so the nodes stop applying the default CNI at boot. Operator: Hermes.
4. **Flannel deletion.** By hand, because Talos does not prune manifests it applied before: `ds/kube-flannel`, `cm/kube-flannel-cfg`, `sa/flannel`, `clusterrole/flannel`, `clusterrolebinding/flannel`. Operator: Hermes.
5. **First node reboot roll.** `talos-0wq-zph`, then `talos-3xg-mwx`, then `talos-ako-s53`, then `talos-5oy-ktd`. Etcd status checked between control-plane reboots. Flannel never came back. Operator: Hermes.
6. **Helm install from the workstation.** `cilium` 1.20.5 into `kube-system` before ArgoCD owned it, with the values block copied from `apps/values.yaml`. The install precedes the merge because ArgoCD itself depends on the CNI being up. Operator: Hermes.
7. **Workload restarts.** The pods that came up without a CNI kept broken sandboxes. Restarts: the CSI set, 63 Deployments, and 29 StatefulSets, including every `ts-*` proxy, `argocd-app-controller`, `redis-ha`, `gitaly`, `prometheus`, `alertmanager`, `loki`. Operator: Hermes.
8. **NetworkPolicy probes.** Runner pods in `default` and `artex`, both blocked as required, then deleted. Operator: Hermes.
9. **Bootstrap apply.** The canonical form after a correction: `kubectl --context yornik-sharkshere apply --server-side --force-conflicts -k bootstrap/argocd/` from a current checkout. An earlier `-f` shortcut was wrong and was superseded the same hour; the incident doc of 2026-09-17 already records why the canonical form is binding. Operator: Hermes.
10. **Helm rollback.** The IPv6 detour stalled two agents; `helm rollback cilium 1 -n kube-system` returned the release to revision 1 values. Git expressed the revert, but the release-level rollback only exists on the cluster. Operator: Hermes.
11. **Second node reboot roll.** All four nodes again, to clear the startup state the stalled agents left behind. All agents came up clean. Operator: Hermes, on the instruction of the user.
12. **ArgoCD restarts.** `argocd-application-controller` StatefulSet and `argocd-repo-server` Deployment, restarted while chasing a suspected stale comparison. The suspicion was later proven wrong: the operator had polled the helm release values, which ArgoCD does not manage, instead of the ConfigMap. The restarts did no harm and stayed recorded. Operator: Hermes.
13. **Traefik restart.** The fail2ban plugin download had failed at boot through the degraded network of the window. A rollout restart after the MTU fix re-downloaded the plugin and restored the hosts. The stale `Succeeded` debris pod was deleted. Operator: Hermes.
14. **qBittorrent restart.** A rollout restart was tried for the 502; it rebuilt the same broken firewall and changed nothing. The real fix is PR #859. Operator: Hermes.
15. **Alerting resume.** The cluster-health cron job unpause, the Alertmanager silence removal, and the Uptime Kuma window end. The first unpause attempt died on a gateway drain and was repeated successfully. The Kuma leg was done by the user. Actor: Hermes, with one user action.

## Where the follow-up incidents live

- `2026-12-17-cilium-mtu-tailscale-proxy-throughput.md`: the MTU auto-detect defect, the crawl, the correction, the measured acceptance.
- `2026-12-17-traefik-fail2ban-plugin-download-cni-window.md`: the plugin download that failed through the degraded network.
- `2026-12-17-gluetun-firewall-cilium-pod-addressing.md`: the gluetun firewall under the Cilium /32 pod addressing.

## Follow-up

- The hubble relay crashloops; it needs its own fix.
- The node InternalIP change to the LAN subnet, then the removal of the explicit MTU, are the full MTU fix.
- The kube-proxy replacement needs `socketLB.hostNamespaceOnly: true`.
- The kube-proxy image is `registry.k8s.io/kube-proxy:v1.36.0` against kubelet v1.37.4; the Omni Bootstrap Manifests diff chore closes the gap.
- The public canary GET and the plugin pin release age, from the 2026-12-02 incident, are still open.
