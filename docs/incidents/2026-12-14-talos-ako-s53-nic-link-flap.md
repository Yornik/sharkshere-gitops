# A NIC link flap on talos-ako-s53 took the Kubernetes API server down for 3 minutes

**Date:** 2026-12-14
**Component:** `talos-ako-s53` network interface `enp3s0`, CNPG leader leases, kube-apiserver static pods
**Severity:** medium. Every database-backed service errored for about 3 minutes. No data was lost.

## Effect

At 21:32:41 UTC, Talos removed the static pods of `kube-apiserver`, `kube-controller-manager` and `kube-scheduler` from `talos-ako-s53`. The API server served no requests for about 3 minutes. Talos re-rendered the static pods at 21:35:40, and the pods served again from 21:37:21.

The API outage tripped the CloudNativePG leader-lease protection on all 3 Postgres nodes. Both `gitlab-pg-2` and `openproject-pg-2` logged `Primary lease about to expire with PostgreSQL still running, forcing a stop` and shut down at 21:33:47. The 2 `openproject-web` pods exited 137 at 21:34:49. GitLab, OpenProject and every other database-backed application returned errors. The Matrix homeserver stayed up; its pod sits on `talos-5oy-ktd`. That node did not lose a link.

The node reported `NodeNotReady` at 21:35:07 and `NodeReady` again at 21:36. The health cron stayed silent, by design: the full episode lasted under the 60-minute gate. The operator saw the outage in his own client and asked about it 8 minutes later.

## Cause

The physical network link of `talos-ako-s53` failed. The kernel log shows `enp3s0: NIC Link is Down` at 21:32:12. The link then bounced 3 times within 40 seconds and renegotiated down to 100 Mbit/s at 21:32:47.

The iSCSI sessions to the NAS rode the same interface. 4 connections logged `ping timeout of 5 secs expired` and `detected conn error (1022)` between 21:32:19 and 21:32:22. The `etcd` service then failed its health check with `context deadline exceeded` at 21:32:41. Talos removed the control-plane static pods in the same second.

The same interface dropped link 3 more times earlier that day: 12:10:59, 12:11:32 and 19:55:02. The morning drops explain the restarts of a control-plane component and of the CNPG operator at 12:12. They carried no visible service effect. The evening burst escalated the same fault to a full control-plane loss.

Git holds no change that explains it. The last merge landed at 09:13 UTC, and no Application synced that evening. The node load spiked to 11.7 with no container above 1 core. Memory stayed at 74 percent free, and no node rebooted: all 4 boot times stayed at 2026-11-24.

## Correction

The operator reseated the UTP cable of the node. The link came back at 21:59:35, bounced during the reseat, and negotiated at 2500 Mbit/s from 22:00:17. A 1-hour watch of the kernel log confirmed no further drops.

Git needed no change. No manifest pins the network interface. The fault was physical.

## Prevention

- Alert on carrier flaps. The node exporter already counts them in `node_network_carrier_changes_total`. A rule on its rate per node catches the next flap before it escalates. Gap G21 records this.
- A link that negotiates down to 100 Mbit/s is a fault signature. It means the cable or the switch port renegotiated in degraded mode.
- If the interface flaps again at 2500 Mbit/s, force 1 Gbit/s on it or turn off energy-efficient ethernet. The Intel i226 2.5 GbE controller has a known link-flap history.
- The 60-minute gate hides control-plane outages shorter than 1 hour. This is the standing choice. The gap row G21 separates the flap signal from the gate: the flap rule fires in minutes, not after the gate.

## Evidence

- Kernel log of `talos-ako-s53`, 21:32 window:
  - `21:32:12 igc 0000:03:00.0 enp3s0: NIC Link is Down`
  - `21:32:19 connection62:0: ping timeout of 5 secs expired, recv timeout 5, last rx 4732753536, last ping 4732754787, now 4732756096`
  - `21:32:41 service[etcd](Running): Health check failed: context deadline exceeded`
  - `21:32:41 removed static pod {controller: k8s.StaticPodServerController, id: kube-apiserver}` (and `kube-controller-manager`, `kube-scheduler`)
  - `21:35:40 service[etcd](Running): Health check successful`, then `rendered new static pod` for the same 3 pods
- CNPG log, `gitlab-pg-2`: `Primary lease about to expire with PostgreSQL still running, forcing a stop` at 21:33:47.770. Same line for `openproject-pg-2` at 21:33:47.467, with `leaseAge` 13.1 s and the instance-to-instance check timing out at `https://10.244.0.143:8000/failsafe`.
- Prometheus, `talos-ako-s53`: `kubelet` up 0 for the samples 21:33:45 to 21:34:30. `node_load1` peaked at 11.7 at 21:34:30. Memory available stayed above 74 percent. `node_boot_time_seconds` did not change on any of the 4 nodes.
- Git: last merge to `main` at 2026-12-14 09:13 UTC (PR #834); no commit after 20:00 UTC; no ArgoCD deploy started that evening.
- Recovery: `enp3s0` up at 2500 Mbit/s from 22:00:17 UTC; all 4 nodes `Ready`; both CNPG clusters report all 3 instances `healthy`; no alert firing except `Watchdog`.
