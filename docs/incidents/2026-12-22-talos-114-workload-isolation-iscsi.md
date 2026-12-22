# Talos 1.14 workload isolation broke democratic-csi iSCSI mounts during the upgrade roll

**Date:** 2026-12-22
**Component:** Omni Talos v1.14 config contract (`SecurityProfileConfig`), `democratic-csi` (`ISCSIADM_HOST_STRATEGY: nsenter`), CloudNativePG (`gitlab-pg`, `openproject-pg`)
**Severity:** major outage of iSCSI-backed workloads. External Uptime Kuma recorded downtime across 16 of 22 active monitors between 18:09:00 UTC and 18:43:51 UTC (60 s poll interval). Six public services experienced 17 to 28 minutes of downtime: OpenProject (28 min), GitLab (25 min), Jellyfin (24 min), Foundry (19 min), Matrix (18 min), and Grimmory (17 min). Ten other hosts saw 1 to 2 minute blips during Traefik and pod reschedules; 6 monitors had zero downtime. No data loss.

## Effect

At 17:05 UTC, the Omni cluster config version contract for `sharkshere` moved from `v1.12` to `v1.14`. Four legacy `v1alpha1` user ConfigPatches blocked config generation until they were migrated to Talos v1.14 multi-document format.

Once the config migration and the Talos `1.14.8` to `1.14.9` rolling upgrade started around 18:05 UTC:

- Every node that rebooted under the `v1.14` contract booted with `SecurityProfileConfig` set to `workloadIsolation: true`.
- `talos-0wq-zph`, `talos-3xg-mwx`, and `talos-ako-s53` came back with CRI containerd, kubelet, and all pods inside `sandboxd` (`/proc/1/cmdline` equal to `/sbin/sandboxd`).
- Every iSCSI PVC mount on those 3 nodes failed in `democratic-csi-iscsi-node` with `failed to find iscsid pid for nsenter`. The cluster carries 41 iSCSI PVCs.
- `finfra.party` (Matrix / Tuwunel) returned HTTP 503 on Traefik. Foundry, Grimmory MariaDB, ARTEX, Prometheus, Alertmanager, Grafana, and secure-file-share stayed in `ContainerCreating` or `Init`.
- `talos-5oy-ktd` (machine 4/4, still on Talos 1.14.8 without `sandboxd`) could not drain because CNPG PodDisruptionBudgets blocked eviction while replicas on the 3 sandboxed nodes could not mount their iSCSI volumes. The drain timed out after 5 minutes (`configapplystatus: 3`).
- During the `talos-ako-s53` drain at 18:11 UTC, `gitlab-pg` switched over from `gitlab-pg-2` to `gitlab-pg-1` and `openproject-pg` switched over from `openproject-pg-1` to `openproject-pg-2`. Both promoted instances immediately hit a secondary CloudNativePG `ReplicaDiverged` trap caused by stale pre-PG19 `.history` files in the S3 WAL archive (`00000026.history` for timeline 38, `0000002C.history` for timeline 44). CNPG fenced `gitlab-pg-1`, `gitlab-pg-3`, `openproject-pg-2`, and `openproject-pg-3`. The fenced pods on `talos-5oy-ktd` kept renewing the primary Kubernetes `Lease` objects, which blocked the real primaries (`gitlab-pg-2` and `openproject-pg-1`) from starting Postgres.
- About 1 hour after recovery, `sharkshere-cluster-health` and `KubeContainerWaiting` fired on 31 stale `Failed` pods (`Init:ContainerStatusUnknown`, `ContainerStatusUnknown`, `Error`, `Init:Error` with `Pod was terminated in response to imminent node shutdown.`) left behind across `artex`, `asf`, `foundry`, `gitlab`, `grimmory`, `jellyfin`, `kube-system`, `matrix`, `monitoring`, `muse`, `openproject`, and `vikunja` after the 3 control planes were cordoned and rebooted via `talosctl reboot` without draining or cleaning up terminated pods. The post-recovery verification check had filtered out `status.phase=Failed`, so those 31 pods stayed unnoticed until the 60-minute alert gate tripped.

### Measured downtime (Uptime Kuma)

External Uptime Kuma (`louislam/uptime-kuma` on the Hermes host, 22 active monitors, 60 s heartbeat interval) measured the following `status = 0` (DOWN) windows between 18:09:00 UTC and 18:43:51 UTC:

| Monitor | Total downtime | Windows (UTC) | Primary driver |
|---|---|---|---|
| `plan.yornik.eu` | 28 min (1680 s) | `18:09:52 -> 18:37:52` | iSCSI mount block + `openproject-pg` CNPG lease deadlock |
| `git.yornik.eu` | 25 min (1500 s) | `18:12:50 -> 18:37:50` | `gitlab-pg` CNPG lease deadlock |
| `jelly.yornik.eu` | 24 min (1440 s) | `18:17:51 -> 18:40:51` (1380 s), `18:42:51 -> 18:43:51` (60 s) | Pending while `talos-5oy-ktd` was cordoned for upgrade, then 60 s follow-up reboot out of `sandboxd` |
| `cavecafe.party` | 19 min (1140 s) | `18:09:46 -> 18:28:46` | iSCSI mount block on `talos-0wq-zph` |
| `finfra.party` | 18 min (1080 s) | `18:09:50 -> 18:27:50` | iSCSI mount block on `talos-0wq-zph` |
| `books.yornik.eu` | 17 min (1020 s) | `18:09:11 -> 18:10:11` (60 s), `18:17:11 -> 18:33:11` (960 s) | Initial Traefik move, then `grimmory-mariadb` iSCSI mount block |
| `secure-share.yornik.eu` | 2 min (120 s) | `18:12:56 -> 18:13:56` (60 s), `18:23:56 -> 18:24:56` (60 s) | Node reschedule blips (HTTP 503) |
| `registry.git.yornik.eu` | 1 min (60 s) | `18:23:54 -> 18:24:54` | Node reschedule blip (HTTP 503) |
| `bokings-driessen.party`, `fedishark.eu`, `go-learn.party`, `omni.fedishark.eu`, `passwords.yornik.eu`, `pub.fedishark.eu` | 1 min (60 s) each | `18:26:45 -> 18:27:54` | Single TLS drop while Traefik moved off `talos-0wq-zph` during reboot |
| `www.yornik.eu`, `yornik.eu` | 1 min (60 s) each | `18:09:00 -> 18:10:01` | Single TLS drop during initial Traefik move |

Six active monitors recorded zero DOWN heartbeats: `rtc.finfra.party`, `secrets.yornik.eu`, `todo.yornik.eu`, `vesper-labs.org`, `www.bokings-driessen.party`, and `www.fedishark.eu`.

## Cause

Three separate issues combined during the upgrade window:

1. **Talos v1.14 multi-document config contract conflicts.** Omni upgraded the cluster config contract to `v1.14`, which generates standalone `KubeletConfig`, `KubeNodeConfig`, and `KubeProxyConfig` documents. Four user patches still used deprecated `v1alpha1` fields (`.machine.kubelet.extraMounts`, `.machine.kubelet.extraConfig`, `.cluster.proxy.extraArgs`, and `.cluster.allowSchedulingOnControlPlanes`), which are mutually exclusive with the new documents.
2. **Talos v1.14 `workloadIsolation: true` hides host `ext-iscsid` from `nsenter`.** Omni's `v1.14` contract added `SecurityProfileConfig` with `workloadIsolation: true`. That setting places CRI containerd, kubelet, and all pods (including `hostPID: true` pods) inside a dedicated PID and mount namespace anchored by `/sbin/sandboxd`. Talos's `iscsi-tools` extension runs `ext-iscsid` outside `sandboxd` under host PID 1 (`machined`). `democratic-csi` was configured with `ISCSIADM_HOST_STRATEGY: nsenter`, whose wrapper script runs `pgrep --exact --oldest iscsid`. Inside `sandboxd`, `pgrep` returns no PID, so every iSCSI mount fails.
3. **Stale S3 timeline history files caused false `ReplicaDiverged` fencing and a CNPG primary-lease deadlock.** Both `gitlab-pg` and `openproject-pg` ran on timeline 1 after their Postgres 19 major upgrade, while their S3 WAL buckets still contained `.history` files from prior timelines (`00000026.history` and `0000002C.history`). During switchover promotion, Postgres saw those archived history files, CNPG's divergence check fenced the promoting replica within 200 ms of promotion (before any client writes or Service cutover), and the fenced instance-manager kept renewing the primary `Lease` until the fenced pod was deleted.

## Correction

### 1. Migrated Omni ConfigPatches to Talos v1.14 multi-document format

- Deleted `499-9083ac81-0b0c-4380-9d51-4e8ce53f0f33` (`iscsi`, `.machine.kubelet.extraMounts` for `/var/lib/iscsi`). Talos 1.14 removed `extraMounts` from `KubeletConfig` (`siderolabs/talos#14365`). `democratic-csi` mounts `/var/lib/iscsi` as `hostPath` with `type: ""` via containerd, not kubelet.
- Migrated `500-233d2e40-9b47-43a7-866b-88748366575a` (`pids limit`) to `KubeletConfig` (`config.podPidsLimit: 4096`), cluster scope.
- Migrated `500-4d47237f-372f-4164-8bff-b15832ac1875` (`network open`) to `KubeProxyConfig` (`config.nodePortAddresses: [100.64.0.0/10, 192.168.1.0/24]`), narrowed to MachineSet `sharkshere-control-planes` because `KubeProxyConfig` implements `ControlplaneOnlyConfig` and fails worker validation.
- Migrated `500-a67cc793-5766-4da6-8b03-d62bebe59e0c` (`conrolers are allowed to work`) to `KubeNodeConfig` deleting `taints.node-role.kubernetes.io/control-plane` (`$patch: delete`), scoped to `sharkshere-control-planes`.

### 2. Disabled `workloadIsolation` and rolled the sandboxed nodes

A Jev bounded decision (`jev_decide`, confidence 0.96) selected restoring iSCSI via `workloadIsolation: false` first and testing `ISCSIADM_HOST_STRATEGY: chroot` cleanly afterward instead of rushing an untested storage driver change during an active outage.

- Created Omni cluster ConfigPatch `500-disable-workload-isolation` setting `SecurityProfileConfig` `workloadIsolation: false`.
- Verified etcd health (3/3 members synced) and rolling-rebooted the 3 sandboxed control planes one by one via `talosctl reboot` after cordoning each node: `talos-ako-s53`, then `talos-3xg-mwx`, then `talos-0wq-zph`.
- Verified on each node after reboot that `democratic-csi-iscsi-node` saw `/proc/1/cmdline` as `/sbin/init` and a live `iscsid` PID.
- Matrix, Foundry, Grimmory, ARTEX, monitoring, `shared-pg`, and `soiree-pg` recovered automatically as the nodes came back.

### 3. Broke the CNPG lease deadlock and rebuilt fenced replicas

- Verified via `pg_controldata` and container logs that `gitlab-pg-2` (`6D/BA000028`, timeline 1) and `openproject-pg-1` (`E7/AA000028`, timeline 1) held all committed data, and that `gitlab-pg-1` and `openproject-pg-2` were fenced within 184 ms and 133 ms of promotion with zero client writes.
- Deleted the two fenced pods (`gitlab-pg-1` and `openproject-pg-2`, preserving PVCs) to stop their lease renewal loops. `gitlab-pg-2` and `openproject-pg-1` acquired their primary leases and started Postgres within 25 seconds.
- Destroyed and rebuilt the 4 fenced replicas (`gitlab-pg-1`, `gitlab-pg-3`, `openproject-pg-2`, `openproject-pg-3`) via `kubectl cnpg destroy`.
- Deleted 4 pods stuck in `Init:CrashLoopBackOff` backoff timers (`gitlab-sidekiq`, `gitlab-webservice`, `openproject-web`, `openproject-worker`).
- Once `gitlab-webservice` left `talos-5oy-ktd`, Omni retried the drain and upgraded `talos-5oy-ktd` to Talos `1.14.9`. Because Omni had not applied `500-disable-workload-isolation` to `talos-5oy-ktd` before the upgrade reboot, it booted into `sandboxd` and received `workloadIsolation: false` afterward; one follow-up cordon and `talosctl reboot` brought `talos-5oy-ktd` back on `/sbin/init` with `iscsid` PID 643.
- Deleted all 31 stale `Failed` (`Shutdown`) pods left over from the non-drained `talosctl reboot` runs via `kubectl delete pods -A --field-selector=status.phase=Failed`, clearing `KubeContainerWaiting` and leaving zero pods outside `Running`/`Succeeded`.
- Backed up and deleted all stale `.history.gz` files from `s3://cnpg-wal/gitlab-pg/wals/` (37 files: 36 pre-PG19 `00000002..00000026` plus today's aborted `0000001C.history.gz`) and `s3://cnpg-wal/openproject-pg/wals/` (43 files: 42 pre-PG19 `00000002..0000002C` plus today's aborted `0000001A.history.gz`). Verified zero `.history` files remain in S3 or in `pg_wal/` across all 6 pods, and confirmed fresh WAL archiving on timeline 1 via `pg_switch_wal()` (`000000010000006D000000C3` and `00000001000000E7000000B7`). (`shared-pg` and `soiree-pg` are already on timelines 42 and 22 above their pre-PG19 history files and were left untouched.)

## Prevention

- Check Omni `MachinePendingUpdates` for new security or isolation documents (`SecurityProfileConfig`, `VolumeConfig`) before unlocking a Talos config contract migration. A Talos `1.14` default for new clusters is not always safe for upgraded clusters with host-PID CSI drivers.
- Narrowing an existing Omni cluster ConfigPatch in-place by adding `omni.sidero.dev/machine-set` leaves excluded nodes with a stale snapshot in `ClusterMachineConfigPatches` until a cluster-scoped patch is touched. Inspect `omnictl get clustermachineconfigpatches -o yaml` on excluded nodes after any scope change.
- Clean up or isolate S3 WAL archive paths (or bump `serverName`) after a Postgres major upgrade that resets the timeline ID to 1, so stale `.history` files from older timelines cannot trigger false `ReplicaDiverged` fencing on the next switchover.
- Drain nodes before `talosctl reboot`, or explicitly sweep `kubectl delete pods -A --field-selector=status.phase=Failed` right after an emergency reboot. Never exclude `status.phase!=Failed` from post-recovery pod checks: `Shutdown`-failed pods keep a `PodInitializing` container state that trips `KubeContainerWaiting` after 1 hour.

## Evidence

- `kubectl -n matrix describe pod tuwunel-dcdc9f594-lthfn` and `kubectl -n foundry describe pod foundry-9959c466b-f5zqh`: `MountVolume.MountDevice failed ... stderr: "failed to find iscsid pid for nsenter\n"`.
- Live exec inside `democratic-csi-iscsi-node-jgxff` on `talos-0wq-zph` before reboot: `/proc/1/cmdline` was `/sbin/sandboxd`; `pgrep --exact iscsid` returned nothing; `/proc/net/unix` exposed `@ISCSIADM_ABSTRACT_NAMESPACE`; `/host/usr/local/sbin/iscsiadm` ran via `chroot /host /usr/local/sbin/iscsiadm --version` (`2.1.13`) and `-m session` (`No active sessions`, exit 21).
- Live exec across all 4 nodes after `500-disable-workload-isolation` and rolling reboots: `/proc/1/cmdline` is `/sbin/init` with active `iscsid` PIDs on all 4 nodes.
- `pg_controldata` on `gitlab-pg-2` (`6D/BA000028`, timeline 1, `18:11:08`) and `openproject-pg-1` (`E7/AA000028`, timeline 1, `18:11:08`); `gitlab-pg-1` and `openproject-pg-2` `pg_wal/` held stale `00000026.history` (timelines 35-37) and `0000002C.history` (timelines 41-43).
- `kubectl -n gitlab get lease gitlab-pg` and `kubectl -n openproject get lease openproject-pg`: `holderIdentity` remained `gitlab-pg-1` and `openproject-pg-2` (`state: promoting`) while both pods logged `metrics collection skipped due to fencing`.
- Read-only SQLite query against `/var/lib/docker/volumes/uptime-kuma/_data/kuma.db` (`heartbeat` table since `2026-12-22 17:00:00` UTC): 16 of 22 active monitors logged `status = 0` between `18:09:00` and `18:43:51` UTC; worst durations were `plan.yornik.eu` (1680 s), `git.yornik.eu` (1500 s), `jelly.yornik.eu` (1440 s), `cavecafe.party` (1140 s), `finfra.party` (1080 s), and `books.yornik.eu` (1020 s); 6 monitors had zero DOWN heartbeats.
- `sharkshere-cluster-health` cron alert (`job_id: b7cecc592ec5`) fired on `KubeContainerWaiting` across `artex` (1 pod), `gitlab` (4 pods), `openproject` (5 pods), plus `ContainerStatusUnknown` pods in `foundry`, `grimmory`, and `matrix`. `kubectl get pods -A --field-selector=status.phase=Failed` returned 31 pods aged 57 to 69 minutes; deleting them left zero pods matching `status.phase!=Running,status.phase!=Succeeded`.

## Follow-up

- Test `ISCSIADM_HOST_STRATEGY: chroot` with `democratic-csi-iscsi` and `democratic-csi-iscsi-ssd` end-to-end (including block device attach, udev, and mount propagation inside `sandboxd`). Live probes already confirmed `/host/usr/local/sbin/iscsiadm`, `@ISCSIADM_ABSTRACT_NAMESPACE`, `/host/etc/iscsi`, `/host/var/lib/iscsi`, and `/host/run/lock/iscsi` are accessible inside `sandboxd`. If end-to-end mounts pass, migrate `democratic-csi` to `chroot` via a GitOps PR and remove `500-disable-workload-isolation` to restore Talos 1.14 workload isolation.
