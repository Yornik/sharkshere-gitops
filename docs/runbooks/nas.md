# NAS unavailable: restart, shutdown, upgrade, crash and outage runbook

Read this whole runbook before acting. The NAS serves every PVC in the
cluster: the 4 CNPG clusters and tuwunel on iSCSI zvols, the NFS volumes
for the media and SQLite apps, and the `truenas-smb` CIFS shares. Any
unavailability of the NAS hits the writers among them.

The failure mode decides the path. Find yours in the decision table, then
follow that section. Skipping the stop steps of a planned restart turns
filesystems read-only; the repair then is one pod delete per broken
client — see [the incident of 2026-11-29](../incidents/2026-11-29-nas-restart-tuwunel-readonly-rocksdb.md)
and [the incident of 2026-11-01](../incidents/2026-11-01-truenas-27-update-readonly-pv-again.md).

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| You plan to reboot, shutdown or upgrade the NAS | Planned stop | [A](#a-planned-restart-shutdown-or-upgrade) |
| NAS died without warning: power loss, panic, hang | Unplanned outage | [B](#b-unplanned-outage-power-loss-panic-hang) |
| NAS answers on the LAN but the cluster cannot reach it | Path loss | [C](#c-nas-reachable-but-the-cluster-cannot-reach-it) |
| NAS UI up, but NFS/iSCSI/SMB clients broken | Service down | [D](#d-nas-up-but-a-storage-service-is-down) |
| Pool degraded, faulted, or files vanish | Pool trouble | [E](#e-pool-trouble-degraded-or-faulted) |

Detection helpers:

- CSI controllers crash-looping in `democratic-csi`: the NAS API or the
  data path is gone. `kubectl -n democratic-csi get pods`.
- `VolumeRemountedReadOnly` alert: an ext4 mount went read-only. The
  repair is the same in every scenario: a pod delete forces a fresh
  mount. Find the victims with the log scan in step 8.
- `CNPGBackupFailed`: check the object storage first (see the
  2026-11-01 write-up); the NAS is not involved in backups.
- `HomeConnectApplianceOffline`, Mazda, Tibber: not the NAS.

## A. Planned restart, shutdown or upgrade

Stop the clients first, then restart, then bring them back.

### 1. Check the last backups landed

```console
kubectl --context yornik-sharkshere get backups.postgresql.cnpg.io -A \
  --sort-by=.metadata.creationTimestamp | tail -8
```

All 4 clusters need a `completed` backup newer than 24 hours. One failed
backup on a `SlowDown` throttle of the object storage is not a blocker;
see the 2026-11-01 write-up.

### 2. Find every iSCSI client, so the list cannot be stale

```console
kubectl --context yornik-sharkshere get pvc -A -o json | python3 -c \
  'import json,sys; d=json.load(sys.stdin); [print(p["metadata"]["namespace"], p["metadata"]["name"]) for p in d["items"] if "iscsi" in (p["spec"].get("storageClassName") or "")]'
```

This runbook's stop list covers every client it prints. A new line in
this output with no stop step below is a gap: stop it by hand and add
the row to this runbook in the same change.

### 3. Hibernate the 4 CNPG clusters

```console
kubectl cnpg hibernate on openproject-pg -n openproject
kubectl cnpg hibernate on gitlab-pg -n gitlab
kubectl cnpg hibernate on shared-pg -n shared-pg
kubectl cnpg hibernate on soiree-pg -n soiree
```

Wait until each cluster reports 0 pods. The operator takes up to 5
minutes. The `cnpg.io/hibernation` annotation survives ArgoCD
self-heal; a pause of ArgoCD is not needed for it (proven
2026-11-29).

### 4. Stop the other iSCSI writers

```console
kubectl -n matrix scale deploy tuwunel --replicas=0
```

`tuwunel` keeps RocksDB on a 5 GiB zvol. In the restart of 2026-11-29
it was left running and its filesystem went read-only; Matrix was down
for an hour until a pod restart remounted it. Scale it to 0 here.
`heisenbridge` rides along; scaling it is optional.

Everything else that mounts iSCSI (`gitlab-gitaly`, `gitlab-valkey`,
the OpenProject web/worker/hocuspocus set) writes little and survived
both 2026 incidents, but the safe form is: scale to 0 whatever the
command in step 2 printed, and scale it back in step 8.
`grimmory-mariadb` also uses an iSCSI zvol (`grimmory-mariadb-iscsi`).

### 5. Optional: NFS apps

NFS clients survive a NAS restart without data loss, but not without
noise: they stall on I/O while the NAS is down, the liveness probes
fail, and Kubernetes restarts those pods several times until the
export returns (on 2026-11-01 the NFS apps restarted 4 to 6 times
each and were ready again by themselves). Vaultwarden, Vikunja and
GoToSocial keep SQLite on NFS. Scale them to 0 to skip the restart
churn when the window is long or the upgrade touches the NFS
service; leave them and they recover on their own.

### 6. During

- Update from the web interface. Do not run `zpool upgrade`: new pool
  feature flags cannot be undone by a boot environment.
- The cluster is blind to the NAS while it boots. Do not scale
  anything up yet.

### 7. After: wake the CNPG clusters, one at a time

```console
kubectl cnpg hibernate off openproject-pg -n openproject
kubectl cnpg hibernate off gitlab-pg -n gitlab
kubectl cnpg hibernate off shared-pg -n shared-pg
kubectl cnpg hibernate off soiree-pg -n soiree
```

Each cluster stages its instances: the primary first, the replicas
after. A clean hibernated stop rejoins in about a minute per cluster.

### 8. Scan every instance log for read-only lines

Kubernetes `Ready` does not prove a writable filesystem:

```console
kubectl --context yornik-sharkshere get pods -A -l cnpg.io/cluster \
  -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{"\n"}{end}' |
while read ns p; do
  echo "$ns/$p: $(kubectl --context yornik-sharkshere -n "$ns" logs "$p" -c postgres --since=10m 2>/dev/null | grep -c -i 'read-only file system')"
done
```

Every count must be 0. A pod that counts read-only lines: delete it
and let the operator rebuild it, then scan again. Do not start the
next cluster before the current one is clean.

### 9. Start the other clients

```console
kubectl -n matrix scale deploy tuwunel --replicas=1
```

Then scale back whatever step 5 or 4 stopped, each with the same
number it had.

### 10. Verify wide

```console
kubectl --context yornik-sharkshere -n argocd get applications | grep -cv 'Healthy *Synced'
kubectl --context yornik-sharkshere -n openproject exec openproject-pg-1 -c postgres -- \
  psql -U postgres -tAc 'SELECT last_archived_time FROM pg_stat_archiver;'
```

The first line prints 0 when every Application is `Healthy` and
`Synced`. The second must be newer than the restart.

## B. Unplanned outage: power loss, panic, hang

The NAS went down with no preparation. Some iSCSI sessions were
mid-write. The ext4 filesystems remount read-only when the I/O errors
surface; the outage was longer than the 120 second iSCSI recovery
timeout, so this always happens on the busy volumes.

1. Do nothing on the cluster while the NAS is down. Pods block on I/O;
   deleting them now changes nothing and a rebuild needs the NAS
   anyway.
2. Fix the power and boot the NAS. On a hang with no UI: IPMI or a
   physical reset; note the panic text if the console shows one.
3. When the UI answers again, assume EVERY mounted iSCSI filesystem is
   read-only, even where the pod reports `Ready`. Run the log scan of
   step 8, then delete every pod that counted read-only lines, one at
   a time, replicas before the primary. The 2026-11-01 incident has
   the trap list: an instance can look `Ready` while Postgres cannot
   write, and CNPG rebuilds nothing while it is present.
4. tuwunel: `kubectl -n matrix rollout restart deploy/tuwunel`. Same
   repair, one pod.
5. NFS clients: no repair. They block and continue.
6. Finish with steps 9 and 10.
7. If a mount refuses to come back read-write, or RocksDB reports
   corruption after the remount: stop, and restore from the Hetzner
   object storage backups (see the restore runbook). Do not run fsck
   on a mounted zvol.

## C. NAS reachable but the cluster cannot reach it

The UI answers from your laptop but the CSI drivers log
`ECONNREFUSED 192.168.1.42:443`. The NAS is up; the path is broken.

1. Check the tailscale link first: `tailscale status | grep nas`. A
   device that flipped to `offline` or `idle` needs the NAS side
   looked at (tailscale on the NAS, or the LAN cable).
2. Paths in play: cluster nodes → NAS over the LAN (`192.168.1.42`),
   and the tailnet → NAS through the `nas` tagged device. The data
   path is the LAN one; iSCSI does not run over the tailnet.
3. While the path is broken the iSCSI sessions survive for 120
   seconds, then the filesystems go read-only, exactly like scenario
   B. If the path is back within that window, nothing to repair: run
   the log scan of step 8 to confirm.
4. If it is already read-only: repair per scenario B, steps 3 to 6.

## D. NAS up but a storage service is down

The UI renders, but iSCSI, NFS or SMB clients hang. The `iscsitarget`,
`nfs` or `cifs` service did not start after a boot or crashed.

1. UI → System settings → Services: start the service that is down.
2. Clients that already turned read-only: repair per scenario B,
   steps 3 and 4 to 6. Clients that only blocked (NFS) recover alone.
3. A service that does not start: read its log in the UI before
   touching anything else. Do not re-export or re-create shares to
   "fix" it; that can change export identity for all clients at once.

## E. Pool trouble: degraded or faulted

A pool shows `DEGRADED` (a disk died) or `FAULTED` (the pool cannot
be imported). This is the only scenario where backups are the plan.

1. `DEGRADED`: the pool still serves. Replace the failed disk first
   and let it resilver; run no cluster work that you do not need.
   Check `zpool status -v` for data errors on the way.
2. `FAULTED`: the cluster sees I/O errors or stale read-only mounts on
   everything from that pool. Do not delete pods to force remounts in
   a loop; every remount of a broken pool is another torn write.
3. For a faulted pool, bring the cluster down fully (scenario A
   steps 2 to 4, including tuwunel) so no client writes to a half
   live pool, then repair or re-import the pool on the NAS.
4. If the pool is lost: rebuild it, then restore. The CNPG clusters
   restore from Hetzner object storage (see the restore runbook).
   The NFS SQLite apps restore from their backup PVCs or from the NAS
   snapshots. Test the restore path before you need it.
5. After any repair: full pass of steps 8 to 10.

## Reaching the NAS from outside

The NAS web UI is on the tailnet: `https://nas.hedgehog-wage.ts.net`.
The tailnet proxy does not forward the REST API: `/api/v2.0/*` answers
404 through it. Use the UI, or SSH from the LAN side.

SSH over the tailnet is not set up (port 22 is refused on the proxy).
To make the SSH key on the Hermes host work, serve it on the NAS:

```console
sudo tailscale serve --bg --tcp=2222 tcp://localhost:22
```

Then: `ssh -p 2222 -i ~/sshnasprivatekey.key <user>@nas.hedgehog-wage.ts.net`.
