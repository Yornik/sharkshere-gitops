# NAS restart, shutdown or upgrade runbook

Read this whole runbook before touching the NAS. It stops the cluster's
storage clients in the right order, updates the NAS, and brings everything
back. Skipping the stop steps turns filesystems read-only; the repair then
is one pod delete per broken client — see
[the incident of 2026-11-29](../incidents/2026-11-29-nas-restart-tuwunel-readonly-rocksdb.md)
and [the incident of 2026-11-01](../incidents/2026-11-01-truenas-27-update-readonly-pv-again.md).

The NAS serves every PVC in the cluster: the 4 CNPG clusters and tuwunel
on iSCSI zvols, the NFS volumes for the media and SQLite apps, and the
`truenas-smb` CIFS shares. A restart without a stop list breaks the
writers among them.

## Reach the NAS

The NAS web UI is on the tailnet: `https://nas.hedgehog-wage.ts.net`.
The tailnet proxy does not forward the REST API: `/api/v2.0/*` answers
404 through it. Use the UI, or SSH from the LAN side.

SSH over the tailnet is not set up (port 22 is refused on the proxy).
To make the SSH key on the Hermes host work, serve it on the NAS:

```console
sudo tailscale serve --bg --tcp=2222 tcp://localhost:22
```

Then: `ssh -p 2222 -i ~/sshnasprivatekey.key <user>@nas.hedgehog-wage.ts.net`.

## Before: stop the clients

### 1. Check the last backups landed

```console
kubectl --context yornik-sharkshere get backups.postgresql.cnpg.io -A \
  --sort-by=.metadata.creationTimestamp | tail -8
```

All 4 clusters need a `completed` backup newer than 3 hours. One failed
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

`tuwunel` keeps RocksDB on a 5 GiB zvol; left running through a NAS
restart it turns read-only and Matrix goes down (2026-11-29).
`heisenbridge` rides along; scaling it is optional.

Everything else that mounts iSCSI (`gitlab-gitaly`, `gitlab-valkey`,
the OpenProject web/worker/hocuspocus set) writes little and survived
both 2026 incidents, but the safe form is: scale to 0 whatever the
command in step 2 printed, and scale it back in step 8.

### 5. Optional: NFS apps

NFS clients survive a NAS restart without repair: they block on I/O
and continue when the export returns. Vaultwarden, Vikunja and
GoToSocial keep SQLite on NFS; scale them to 0 only if the restart
window is long or the upgrade touches the NFS service.

## During

- Update from the web interface. Do not run `zpool upgrade`: new pool
  feature flags cannot be undone by a boot environment.
- The cluster is blind to the NAS while it boots. Do not scale
  anything up yet.

## After: bring the clients back

### 6. Wait for the NAS to answer

The UI on `https://nas.hedgehog-wage.ts.net` must render, and the
`iscsitarget` service must be `RUNNING` before any client starts.

### 7. Wake the CNPG clusters, one at a time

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
