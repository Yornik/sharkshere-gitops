# CloudNativePG first aid

The 4 clusters: `openproject-pg`, `gitlab-pg`, `shared-pg`, `soiree-pg`.
3 instances each, data and WAL on `truenas-ssd-iscsi` zvols, backups to
Hetzner object storage through the barman-cloud plugin. Deep detail and
the war stories live in
[docs/incidents/2026-11-01-truenas-27-update-readonly-pv-again.md](../incidents/2026-11-01-truenas-27-update-readonly-pv-again.md)
and [docs/incidents/2026-11-29-nas-restart-tuwunel-readonly-rocksdb.md](../incidents/2026-11-29-nas-restart-tuwunel-readonly-rocksdb.md).

## Health checks

```console
kubectl -n <ns> get cluster <name> -o jsonpath='{.status.phase}'
kubectl -n <ns> get pods | grep <name>
kubectl -n <ns> exec <primary> -c postgres -- psql -U postgres -tAc 'SELECT last_archived_time FROM pg_stat_archiver;'
```

A cluster is fine when the phase reads `Cluster in healthy state`, all
instances are `2/2`, and the archiver time moves.

## CNPGClusterNoReadyInstance, CNPGClusterInstanceNotReady, CNPGInstanceNotAnswering

An instance is down or not serving. Read the pod events and the
`postgres` container log first. If the log holds `read-only file system`
lines, the NAS path broke: run
[the NAS runbook](nas.md) scenario check, then delete the broken pod so
the kubelet mounts the zvol again.

CAUTION: an instance can report `Ready` while Postgres cannot write.
The readiness probe proves the socket, not the disk. Trust the log
scan, not the probe.

## CNPGReplicaNotStreaming, CNPGReplicationLagHigh

A replica stopped streaming or lags. Check the replica's log for
connection errors, and the NAS path. A replica that lags after a NAS
event usually recovers on its own; if the WAL backlog grows, delete
the replica pod and let CNPG re-clone or re-attach it.

## CNPGWalArchiveFailing

WAL archiving to object storage fails. Check the `plugin-barman-cloud`
sidecar log on the primary:

```console
kubectl -n <ns> logs <primary> -c plugin-barman-cloud --tail=50
```

`SlowDown` answers are object-storage throttles; the archive retries
on its own. Do nothing unless the failures persist for hours.

## CNPGBackupFailed, CNPGBackupTooOld

Read the plugin log for the exact upload error. Known causes:
`SlowDown` (throttle, self-heals, see the 2026-11-01 write-up) and
`InvalidArgument` on `PutObject` (object-storage side change; test a
manual backup before changing anything). A failed Backup resource
stays failed and is not re-run; the next scheduled backup or a manual
Backup resource is the recovery (observed 2026-11-01: two failed
backups stayed failed, a manual Backup completed the same evening).

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata:
  name: <cluster>-manual
  namespace: <ns>
spec:
  cluster:
    name: <cluster>
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
```

## CNPGVolumeFillingUp, CNPGVolumeAlmostFull

The data or WAL zvol fills. Find the space hog first: WAL grows when a
replica stops streaming, or archiving fails. Do not delete WAL by
hand; fix the cause and let CNPG clean up.

## CNPGInstanceFenced

CNPG fenced an instance (failed check). Read the fence reason in the
cluster status before releasing anything.

## CNPGMetricsAbsent

No metrics from an instance: the pod is gone or the exporter sidecar
died. `kubectl -n <ns> get pods` first; this is usually a symptom of
one of the cases above, not its own problem.

## Storage-side emergencies

For anything about the volumes themselves (read-only mounts, the NAS
being down, planned restarts), follow [the NAS runbook](nas.md).
