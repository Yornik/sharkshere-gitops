# The nightly Foundry backup failed: the tarball passed the 5 GB single-PUT limit

**Date:** 2026-12-14
**Component:** `foundry` namespace, CronJob `foundry-backup`, `backup.js`, PVC `foundry-data`, bucket `yornik-foundry-backups` on Hetzner Object Storage
**Severity:** no offsite backup since 2026-12-13 03:25 UTC. The DM tile library has no offsite copy. No data was lost.

## Effect

The CronJob run at 2026-12-14 03:25 UTC failed. The job `foundry-backup-29953645` exited 1 on both attempts. The last successful upload is `foundry-2026-12-13.tgz`.

The failed run left its staging tarball on the data volume, by design. The volume held 23 GB of 25 GB, 92 percent. `KubeJobFailed` and `KubePersistentVolumeFillingUp` fired after the 60-minute gate. The health cron reported both.

## Cause

PR #831 grew the PVC for the DM tile library. The library lives under `Data/assets` and holds 11 GB. The import landed on 2026-12-13, after the last good run.

`backup.js` tars the volume and uploads the tarball with one presigned PUT. The tarball became 11 GB. Hetzner Object Storage documents the ceiling: up to 5 GB per object in a single PUT operation. A larger object needs multipart upload. The job log shows the answer:

```text
tar: file changed during the read; uploading the crash-consistent copy
Error: HTTP 400
    at IncomingMessage.<anonymous> (/scripts-backup/..2026_12_13_13_48_50.1110401722/backup.js:103:23)
```

The two tar lines are the known live-write race. PR #758 accepted that race and uploads the crash-consistent copy. They are not the failure.

The `request()` helper rejects with the status code alone. It drops the response body. The body would name the cause. The job log therefore says only `HTTP 400`.

## Correction

1. The operator removed the stranded `/data/foundry-backup.tgz`. The volume returned to 12 GB of 25 GB, 49 percent.
2. PR #832 expands `foundry-data` to 35 Gi. The nightly staging window stays under 70 percent.
3. PR #834 adds multipart upload to `backup.js`. A live run of the new code uploaded 11.4 GB in 43 parts and passed the offsite check.

## Prevention

1. `backup.js` must log the response body on any non-2xx answer. The body names the cause. This change rides the multipart PR.
2. Multipart upload removes the ceiling: parts up to 5 GB, up to 10,000 parts per object.
3. A backup that stages on its own source volume owns a size line in the PVC comment. The comment in `pvc-data.yaml` now carries that math and points here.
4. Monitoring worked. Both alerts passed the 60-minute gate and reached the health cron. No gap row.

## Evidence

- `ls -lh` in the pod, before removal: `-rw-r--r-- 1 node node 11G Dec 14 04:51 /data/foundry-backup.tgz`.
- `du` in the pod: `Data/assets` 11 GB, `ddb-images` 530 MB, `systems` 381 MB, `modules` 266 MB, `worlds` 34 MB.
- `df` in the pod: 23 GB of 25 GB, 92 percent, before removal. 12 GB of 25 GB, 49 percent, after.
- CronJob status: `lastSuccessfulTime 2026-12-13T03:25:05Z`. The job that failed started 2026-12-14T03:25:00Z.
- Hetzner Object Storage overview, Limits: `Up to 5 GB per object in a single PUT operation`. https://docs.hetzner.com/storage/object-storage/overview
- The health cron report of 2026-12-14 lists both firing alerts and the failed job.
