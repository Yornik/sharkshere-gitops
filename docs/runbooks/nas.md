# NAS unavailable: restart, shutdown, upgrade, crash and outage runbook

Read this whole runbook before acting. The NAS serves every PVC in the cluster. That includes 4 CNPG clusters and 9 other workloads on iSCSI zvols. It also serves NFS volumes for media and SQLite apps, and `truenas-smb` CIFS shares. Any NAS outage hits the writers among them.

The failure mode decides the path. Find the symptom in the decision table, then follow that section. If an operator skips the stop steps of a planned restart, ext4 filesystems turn read-only. Pod restarts then repair the broken mounts. See [the 2026-11-29 incident](../incidents/2026-11-29-nas-restart-tuwunel-readonly-rocksdb.md). See [the 2026-11-01 incident](../incidents/2026-11-01-truenas-27-update-readonly-pv-again.md).

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| You plan to reboot, shutdown or upgrade the NAS | Planned stop | [A](#a-planned-restart-shutdown-or-upgrade) |
| NAS died without warning: power loss, panic, hang | Unplanned outage | [B](#b-unplanned-outage-power-loss-panic-hang) |
| NAS answers on the LAN but the cluster cannot reach it | Path loss | [C](#c-nas-reachable-but-the-cluster-cannot-reach-it) |
| NAS UI up, but NFS/iSCSI/SMB clients broken | Service down | [D](#d-nas-up-but-a-storage-service-is-down) |
| Pool degraded, faulted, or files vanish | Pool trouble | [E](#e-pool-trouble-degraded-or-faulted) |

Detection helpers:

- CSI controllers crash-looping in `democratic-csi`: the NAS API or the data path is gone. Check `democratic-csi` pods.
- `VolumeRemountedReadOnly` alert: an ext4 mount went read-only. A pod delete forces a fresh mount in every scenario. Find the victims with the log scan in step 8.
- `CNPGBackupFailed`: check object storage first (see the 2026-11-01 write-up). Backups do not use the NAS.
- `HomeConnectApplianceOffline`, Mazda, Tibber: not the NAS.

## A. Planned restart, shutdown or upgrade

Stop the clients first, then restart, then bring them back.

### 1. Check the last backups landed

```console
kubectl --context yornik-sharkshere get backups.postgresql.cnpg.io -A \
  --sort-by=.metadata.creationTimestamp | tail -8
```

All 4 clusters need a `completed` backup newer than 24 hours. One failed backup on a `SlowDown` throttle of the object storage is not a blocker.

### 2. Find every iSCSI client, so the list cannot be stale

```console
kubectl --context yornik-sharkshere get pvc -A -o json | python3 -c \
  'import json,sys; d=json.load(sys.stdin); [print(p["metadata"]["namespace"], p["metadata"]["name"]) for p in d["items"] if "iscsi" in (p["spec"].get("storageClassName") or "")]'
```

This stop list covers every client that the command prints. If a new line appears with no stop step below, stop it by hand. Add the missing row to this runbook in the same change.

### 3. Hibernate the 4 CNPG clusters

```console
kubectl cnpg hibernate on --context yornik-sharkshere openproject-pg -n openproject
kubectl cnpg hibernate on --context yornik-sharkshere gitlab-pg -n gitlab
kubectl cnpg hibernate on --context yornik-sharkshere shared-pg -n shared-pg
kubectl cnpg hibernate on --context yornik-sharkshere soiree-pg -n soiree
```

Wait until each cluster reports 0 pods. The operator takes up to 5 minutes. Put `--context` after the `cnpg hibernate on` subcommand. The `cnpg.io/hibernation` annotation survives ArgoCD self-heal, so CNPG needs no ArgoCD pause (a live test on 2026-11-29 showed this).

### 4. Pause ArgoCD and stop all other iSCSI writers

CAUTION: Pause ArgoCD auto-sync before scaling Deployments or StatefulSets. Every Application sets `selfHeal: true`, so ArgoCD reverts a manual scale within seconds.

Pause `root` first, then pause the 7 Applications that own iSCSI workloads:

```console
kubectl --context yornik-sharkshere -n argocd patch application root \
  --type merge -p '{"spec":{"syncPolicy":{"automated":null}}}'
for app in artex foundry gitlab gitlab-valkey grimmory matrix openproject; do
  kubectl --context yornik-sharkshere -n argocd patch application "$app" \
    --type merge -p '{"spec":{"syncPolicy":{"automated":null}}}'
done
```

Scale every non-CNPG iSCSI workload and its paired application pods to 0:

| Namespace | Scale to 0 | iSCSI volumes |
|---|---|---|
| `artex` | `deploy/artex` | `artex-data`, `artex-keys` |
| `foundry` | `deploy/foundry` | `foundry-data` |
| `grimmory` | `deploy/grimmory-mariadb`, `deploy/grimmory` | `grimmory-mariadb-iscsi` |
| `matrix` | `deploy/tuwunel`, `deploy/heisenbridge` | `tuwunel-data` |
| `gitlab` | `sts/gitlab-gitaly`, `deploy/gitlab-valkey`, `deploy/gitlab-webservice-default`, `deploy/gitlab-sidekiq-all-in-1-v2` | `repo-data-gitlab-gitaly-0`, `gitlab-valkey` |
| `openproject` | `deploy/openproject-web`, `deploy/openproject-worker-default`, `deploy/openproject-hocuspocus` | generic ephemeral `truenas-ssd-iscsi` |

```console
kubectl --context yornik-sharkshere -n artex scale deploy/artex --replicas=0
kubectl --context yornik-sharkshere -n foundry scale deploy/foundry --replicas=0
kubectl --context yornik-sharkshere -n grimmory scale deploy/grimmory deploy/grimmory-mariadb --replicas=0
kubectl --context yornik-sharkshere -n matrix scale deploy/tuwunel deploy/heisenbridge --replicas=0
kubectl --context yornik-sharkshere -n gitlab scale sts/gitlab-gitaly deploy/gitlab-valkey deploy/gitlab-webservice-default deploy/gitlab-sidekiq-all-in-1-v2 --replicas=0
kubectl --context yornik-sharkshere -n openproject scale deploy/openproject-web deploy/openproject-worker-default deploy/openproject-hocuspocus --replicas=0
```

Verify that 0 non-Succeeded pods mount an iSCSI volume:

```console
python3 - <<'EOF'
import json, subprocess
ctx = "yornik-sharkshere"
pvcs = json.loads(subprocess.check_output(["kubectl", "--context", ctx, "get", "pvc", "-A", "-o", "json"]))
iscsi = {(p["metadata"]["namespace"], p["metadata"]["name"]) for p in pvcs["items"] if "iscsi" in (p["spec"].get("storageClassName") or "")}
pods = json.loads(subprocess.check_output(["kubectl", "--context", ctx, "get", "pods", "-A", "-o", "json"]))
for pod in pods["items"]:
    if pod["status"].get("phase") == "Succeeded":
        continue
    ns, name = pod["metadata"]["namespace"], pod["metadata"]["name"]
    for v in pod["spec"].get("volumes", []):
        pvc = v.get("persistentVolumeClaim", {}).get("claimName")
        eph = (v.get("ephemeral") or {}).get("volumeClaimTemplate", {}).get("spec", {}).get("storageClassName", "")
        if (pvc and (ns, pvc) in iscsi) or ("iscsi" in eph):
            print("STILL MOUNTED:", ns, name, pod["status"].get("phase"))
EOF
```

This script prints nothing when the cluster is drained.

### 5. Optional: NFS and SMB apps

NFS clients survive a NAS restart without data loss. They stall on I/O while the NAS is down, probes fail, and Kubernetes restarts them several times. On 2026-11-01 the NFS apps restarted 4 to 6 times and recovered without action.

Vaultwarden, Vikunja and [GoToSocial](gotosocial.md) keep SQLite on NFS. Scale them to 0 if the window is long or the update touches NFS:

```console
for app in gotosocial vaultwarden vikunja; do
  kubectl --context yornik-sharkshere -n argocd patch application "$app" \
    --type merge -p '{"spec":{"syncPolicy":{"automated":null}}}'
done
kubectl --context yornik-sharkshere -n gotosocial scale deploy/gotosocial --replicas=0
kubectl --context yornik-sharkshere -n vaultwarden scale deploy/vaultwarden --replicas=0
kubectl --context yornik-sharkshere -n vikunja scale deploy/vikunja --replicas=0
```

SMB mounts (`jellyfin`, `qbittorrent`, `radarr`, `sonarr`) can return `Stale file handle` after a NAS reboot (a live cutover on 2026-12-22 showed this). Leave them running during the reboot and repair them together in step 9 if needed.

### 6. During

1. Check TrueNAS for 0 active iSCSI sessions before starting the reboot or update:

   ```console
   midclt call iscsi.global.sessions
   ```

   Expected output on the NAS shell: `[]`.
2. Save the TrueNAS configuration with `Export Password Secret Seed` checked before an update.
3. Update or restart from the web interface.
4. WARNING: Do not run `zpool upgrade`. A boot environment cannot undo new pool feature flags.
5. Wait until `https://nas.hedgehog-wage.ts.net/` answers `302` and the `iscsitarget`, `nfs` and `cifs` services report `RUNNING`. Do not scale any workload up while the NAS boots.

### 7. After: wake the CNPG clusters, one at a time

Wake one cluster, wait for `Ready`, and scan its Postgres logs before starting the next cluster:

```console
for c in soiree/soiree-pg shared-pg/shared-pg openproject/openproject-pg gitlab/gitlab-pg; do
  ns="${c%/*}"; name="${c#*/}"
  kubectl cnpg hibernate off --context yornik-sharkshere "$name" -n "$ns"
  kubectl --context yornik-sharkshere -n "$ns" wait --for=condition=Ready cluster/"$name" --timeout=300s
  for p in $(kubectl --context yornik-sharkshere -n "$ns" get pods -l cnpg.io/cluster="$name" -o jsonpath='{.items[*].metadata.name}'); do
    echo "$ns/$p: $(kubectl --context yornik-sharkshere -n "$ns" logs "$p" -c postgres --since=10m 2>/dev/null | grep -c -i 'read-only file system')"
  done
done
```

Each cluster stages its primary first, then its replicas. A clean hibernated stop rejoins in about a minute per cluster.

### 8. Scan every instance log for read-only lines

Kubernetes `Ready` does not prove a writable filesystem. Run a full sweep across every CNPG instance:

```console
kubectl --context yornik-sharkshere get pods -A -l cnpg.io/cluster \
  -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{"\n"}{end}' |
while read ns p; do
  echo "$ns/$p: $(kubectl --context yornik-sharkshere -n "$ns" logs "$p" -c postgres --since=30m 2>/dev/null | grep -c -i 'read-only file system')"
done
```

Every count must be 0. If a pod counts read-only lines, delete it and scan again.

### 9. Restore ArgoCD and start the other clients

Re-enable `automated` sync on `root` and every paused child Application. Re-enabling `gotosocial`, `vaultwarden` and `vikunja` does nothing harmful if you skipped step 5:

```console
for app in artex foundry gitlab gitlab-valkey grimmory matrix openproject gotosocial vaultwarden vikunja root; do
  kubectl --context yornik-sharkshere -n argocd patch application "$app" \
    --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true,"selfHeal":true}}}}'
done
```

NOTE: After auto-sync returns, `gitlab-webservice-default` and `gitlab-sidekiq-all-in-1-v2` stay at 0 replicas (seen on 2026-12-22). HPA owns their replica count, and the chart sets no `replicas` key. Scale each Deployment back in its own command:

```console
kubectl --context yornik-sharkshere -n gitlab scale deploy/gitlab-webservice-default --replicas=2
kubectl --context yornik-sharkshere -n gitlab scale deploy/gitlab-sidekiq-all-in-1-v2 --replicas=1
```

If `radarr`, `sonarr`, `jellyfin`, or `qbittorrent` show `Stale file handle` or `CreateContainerError` after the NAS returns, unmount the shared `csi-smb` node mounts together. All 4 Deployments run in namespace `jellyfin` under separate ArgoCD Applications. Pause `root` and the 4 Applications, then scale all 4 Deployments to 0:

```console
for app in root jellyfin qbittorrent radarr sonarr; do
  kubectl --context yornik-sharkshere -n argocd patch application "$app" \
    --type merge -p '{"spec":{"syncPolicy":{"automated":null}}}'
done
kubectl --context yornik-sharkshere -n jellyfin scale deploy/jellyfin deploy/qbittorrent deploy/radarr deploy/sonarr --replicas=0
```

Wait until all 4 pods exit so kubelet runs `NodeUnstageVolume`:

```console
kubectl --context yornik-sharkshere -n jellyfin get pods | grep -E '^(jellyfin|qbittorrent|radarr|sonarr)-' | grep -v Completed || true
```

When that command prints nothing, restore auto-sync so ArgoCD `selfHeal` brings all 4 Deployments back up with fresh mounts:

```console
for app in jellyfin qbittorrent radarr sonarr root; do
  kubectl --context yornik-sharkshere -n argocd patch application "$app" \
    --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true,"selfHeal":true}}}}'
done
```

### 10. Verify wide

```console
kubectl --context yornik-sharkshere -n argocd get applications | grep -cv 'Healthy *Synced'
kubectl --context yornik-sharkshere -n openproject exec openproject-pg-1 -c postgres -- \
  psql -U postgres -tAc 'SELECT last_archived_time FROM pg_stat_archiver;'
kubectl --context yornik-sharkshere get pods -A | grep -vE 'Running|Completed|NAMESPACE' || true
```

The first line prints 0 when every Application is `Healthy` and `Synced`. The second must be newer than the restart (after the next WAL switch). The third prints nothing. NOTE: If `grimmory-db-backup` fired at `23:15` local time while MariaDB was down, `grimmory` shows `Degraded` until the next scheduled run.

## B. Unplanned outage: power loss, panic, hang

The NAS went down without preparation while iSCSI sessions wrote. The outage lasted longer than the 120 second iSCSI recovery timeout, so ext4 mounts with `errors=remount-ro` turn read-only.

1. Do nothing on the cluster while the NAS is down. Pods block on I/O, and rebuilds need the NAS anyway.
2. Restore power and boot the NAS. Note any panic text on the console.
3. When the UI answers again, assume every mounted iSCSI filesystem is read-only. Run the log scan of step 8.
4. Delete every CNPG pod that counted read-only lines, one at a time, replicas before primary. See the 2026-11-01 incident for the `gitlab-pg` trap: an instance can report `Ready` while Postgres cannot write.
5. Restart the non-CNPG iSCSI clients so kubelet remounts fresh read-write volumes (if a `RollingUpdate` pod stalls on `Multi-Attach`, delete the old pod):

```console
kubectl --context yornik-sharkshere -n artex rollout restart deploy/artex
kubectl --context yornik-sharkshere -n foundry rollout restart deploy/foundry
kubectl --context yornik-sharkshere -n grimmory rollout restart deploy/grimmory-mariadb deploy/grimmory
kubectl --context yornik-sharkshere -n matrix rollout restart deploy/tuwunel deploy/heisenbridge
kubectl --context yornik-sharkshere -n gitlab rollout restart sts/gitlab-gitaly deploy/gitlab-valkey
kubectl --context yornik-sharkshere -n openproject rollout restart deploy/openproject-web deploy/openproject-worker-default deploy/openproject-hocuspocus
```

6. Check SMB mounts (`jellyfin`, `qbittorrent`, `radarr`, `sonarr`) and run the step 9 SMB scale-0 cycle if any pod shows `Stale file handle` or `CreateContainerError`.
7. Finish with step 10.
8. If a mount stays read-only or RocksDB reports corruption, stop and restore from Hetzner object storage. See [restore-soiree-pg.md](restore-soiree-pg.md) and [tuwunel.md](tuwunel.md). Do not run `fsck` on a mounted zvol.

## C. NAS reachable but the cluster cannot reach it

The UI answers from your laptop, while CSI drivers log `ECONNREFUSED 192.168.1.42:443`. The NAS is up and the network path is broken.

1. Check the tailscale link with `tailscale status | grep nas`. An `offline` or `idle` device points to the NAS network or cable.
2. The cluster nodes reach the NAS over the LAN (`192.168.1.42`). iSCSI does not run over the tailnet.
3. If the LAN path returns within 120 seconds, iSCSI sessions survive. Run the step 8 log scan to confirm.
4. If the outage passed 120 seconds, repair per scenario B steps 3 to 7.

## D. NAS up but a storage service is down

The UI renders, while iSCSI, NFS or SMB clients hang. One of `iscsitarget`, `nfs` or `cifs` stopped or did not start at boot.

1. Open the TrueNAS UI, go to System and Services, and start the stopped service.
2. Repair iSCSI and SMB clients per scenario B steps 3 to 7. NFS clients recover without action.
3. If a service refuses to start, read its log in the UI first. Do not recreate shares or targets, because that changes export identities for every client.

## E. Pool trouble: degraded or faulted

A pool shows `DEGRADED` (a disk died) or `FAULTED` (the pool cannot import). Only in this scenario, use the backups.

1. `DEGRADED`: replace the failed disk and let it resilver. Run `zpool status -v` to check for data errors.
2. `FAULTED`: the cluster sees I/O errors across that pool. Do not delete pods in a loop, because every remount adds torn writes.
3. For a faulted pool, run scenario A steps 2 to 4 so no client writes to a half-live pool. Then repair or re-import the pool on the NAS.
4. If the pool is lost, rebuild it and restore. CNPG clusters restore from Hetzner object storage. NFS SQLite apps restore from backup PVCs or NAS snapshots.
5. After any repair, run scenario A steps 7 to 10.

## Reaching the NAS from outside

The NAS web UI lives on the tailnet at `https://nas.hedgehog-wage.ts.net`. TrueNAS 27 removed `/api/v2.0/*` REST and uses WebSocket JSON-RPC at `/api/current`. The tailnet proxy forwards web UI traffic only.

SSH over the tailnet is off by default (port 22 refuses connections on the proxy). To expose SSH over the tailnet from the NAS shell:

```console
sudo tailscale serve --bg --tcp=2222 tcp://localhost:22
```

Then connect with `ssh -p 2222 -i ~/sshnasprivatekey.key <user>@nas.hedgehog-wage.ts.net`.
