# The hubble-relay pod kept a broken sandbox, and its DNS lookups timed out for 8.5 hours after the cluster restart

**Date:** 2026-12-17
**Component:** `hubble-relay` Deployment in `kube-system`, Cilium 1.20.5
**Severity:** Hubble could not observe flows for about 8.5 hours. No traffic broke. The relay only watches. The health cron reported the pod, Alertmanager raised `KubePodCrashLooping`, and the Application `cilium` sat `Progressing`.

## Effect

The cluster restarted at 00:10 UTC. The restart recreated every pod. The ReplicaSet of `hubble-relay` rolled at 00:14:24 UTC.

The Deployment then reported 0 of 1 pods available for about 8.5 hours. The container restarted 139 times. Every attempt looked the same. The gRPC health server came up. About 10 seconds later, the first peer lookup failed:

```text
Failed to create peer notify client for peers change notification; will
try again after the timeout has expired
error="rpc error: code = Unavailable desc = dns: A record lookup error:
lookup hubble-peer.kube-system.svc.cluster.local. on 10.96.0.10:53:
read udp 10.244.0.120:45424->10.96.0.10:53: i/o timeout"
```

The relay retried the lookup every 30 seconds and got a timeout each time. At about 70 seconds of age it logged `Stopping server...` and the container exited with code 0.

## Cause

A container restart does not rebuild the pod sandbox. Every attempt reused the pod IP `10.244.0.120` on node `talos-0wq-zph`. That sandbox carried stale network state from the 00:10 boot race. UDP packets from that address to CoreDNS at `10.96.0.10:53` got no reply. The state was bound to the pod IP, not to DNS, CoreDNS, or the node.

The test that proves it: a fresh `busybox` pod on the same node resolved the same name over the same UDP path, 5 of 5 lookups. Fresh pods in `kube-system` and in `default` resolved fine too. Only the one pod IP failed.

The restart loop never healed the pod, by design of two components. The relay exits when its 30 second peer timeout expires. It logs `Stopping server...` and exits with code 0. The kubelet then reports reason `Completed`, and `restartPolicy: Always` restarts the container in the same broken sandbox. The backoff grows to 5 minutes. 139 restarts never gave the pod a new IP.

Two sibling pods of the same ReplicaSet sat in `Completed` with 13 and 0 restarts. They carried the same fingerprint.

## Correction

One pod delete. The Deployment created a pod with a new sandbox and a new IP:

```sh
kubectl --context yornik-sharkshere -n kube-system delete pod -l k8s-app=hubble-relay
```

The new pod got `10.244.1.113` on `talos-ako-s53`. It connected to all 4 hubble peers in one start, 0 restarts. The Application `cilium` returned to `Healthy`. No manifest change was needed.

## Prevention

1. Read the last restart reason first. `Completed` with exit code 0 is a graceful exit, not a crash. A restart loop with a constant pod IP points at stale sandbox state, not at DNS.
2. Test DNS from a fresh pod pinned to the same node before debugging the CNI. If it resolves, delete the stuck pod. One pod delete costs less than a CNI debug session.
3. The runbook carries the fingerprint and the fix. See the section "Hubble Relay does not start after a full restart" in [`../runbooks/cilium.md`](../runbooks/cilium.md).

## Evidence

- `kubectl get pod -o custom-columns` on the pod: `restarts=139 lastReason=Completed exitCode=0`.
- The log lines above, from `kubectl logs --previous`.
- A fresh `busybox` pod in `kube-system` resolved `hubble-peer.kube-system.svc.cluster.local` against `10.96.0.10` to `10.100.188.48`.
- A fresh `busybox` pod pinned to `talos-0wq-zph` with pod IP `10.244.0.12` resolved the same name 5 of 5 times.
- The pod delete at 08:38 UTC: new pod `10.244.1.113`, `Connected` to peers `talos-0wq-zph`, `talos-3xg-mwx`, `talos-ako-s53`, `talos-5oy-ktd` within 1 second.
- The same boot race left about 65 stale `cilium-operator` pods in `ContainerStatusUnknown` and stale `Error` pods in 5 other namespaces. All were leftovers. A delete cleaned them; no replacement failed. A pod delete for the relay pod was the only repair the restart needed.
- An advisory consult (Antigravity) ranked the stale-sandbox hypothesis second and the node-routing hypothesis first. The node-pinned test disproved the node hypothesis before any action.
