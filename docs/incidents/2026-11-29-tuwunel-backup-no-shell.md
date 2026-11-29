# The nightly backup failed on its first run: the server image has no shell to receive the signal

**Date:** 2026-11-29
**Component:** `matrix` Application, CronJob `tuwunel-backup`, `deploy/tuwunel` image `sha256:5e42c29e`
**Severity:** the database had no backup from the first deploy (2026-11-28) until the fix. The cluster was 1 RocksDB fault away from a loss of all rooms, accounts and state with nothing to restore from. Media and the bridge registration were unaffected: media lives in S3, the registration in a Secret.

## Effect

The first nightly backup attempt (2026-11-29 04:43 Europe/Amsterdam) failed. Both attempts of the Job `tuwunel-backup-29932063` errored the same way, and `KubeJobFailed` paged about 12 hours after the job started.

The alert delay was its own finding: the Job container image (`alpine/k8s:1.37.2`) had no cached copy on the node that ran the job, and the pull from Docker Hub stalled behind pull limits for most of that window. The failure itself answered in under a second once the container ran; the cluster just could not report it.

## Cause

The backup design is upstream's: the CronJob execs into the server container and sends `SIGUSR2`, which runs `server backup-database` (from `admin.signal_execute`). The trigger command was written against a shell that does not exist:

```text
$ kubectl -n matrix exec deploy/tuwunel -- /bin/sh -c 'kill -USR2 1'
error: ... OCI runtime exec failed: exec failed:
unable to start container process: exec: "/bin/sh":
stat /bin/sh: no such file or directory
```

The Tuwunel image is distroless. A probe of the 8 paths a trigger script would plausibly need (`/bin/sh`, `/bin/bash`, `/busybox`, `/bin/busybox`, `/usr/bin/busybox`, `/usr/bin/env`, `/bin/kill`, `/usr/bin/killall5`) found nothing: the image holds the server binary and little else. The manifest comment even said "the image ships no procps" and still routed the signal through a shell.

No CI check can catch this class of failure. The target image's filesystem is invisible in git, and no validator executes a command inside it.

## Correction

The Deployment gains `shareProcessNamespace: true` and a `signal-shell` sidecar: the official busybox, pinned at `public.ecr.aws/docker/library/busybox:1.37.0` (AWS mirror, off Docker Hub), running `tail -f /dev/null` with all capabilities dropped. The sidecar runs as UID 65532, the same UID as the server: Linux allows a signal between processes of the same UID without any capability, and root with `CAP_KILL` dropped would get `EPERM` against a 65532 process.

The CronJob now execs that sidecar:

```sh
kubectl -n matrix exec deploy/tuwunel -c signal-shell -- \
  /bin/sh -c 'set -eu; pid=""; for p in $(pidof tuwunel); do \
    if ! grep -q -- "--health-check" "/proc/$p/cmdline" 2>/dev/null; \
    then pid="$p"; break; fi; done; \
    [ -n "$pid" ]; kill -USR2 "$pid"'
```

The `--health-check` filter exists because the readiness and liveness probes exec the same binary name, so `pidof` can list a probe next to the server; the filter takes the process without the probe flag. An empty result fails the job instead of signaling a probe.

The job image moves to `registry.k8s.io/kubectl:v1.37.3`, the official Kubernetes registry, so the nightly path no longer depends on Docker Hub. That image is minimal too: its entrypoint is `/bin/kubectl` and it has no shell, so the job passes `args` to the entrypoint and runs no shell of its own. The Job RBAC is unchanged.

## Prevention

1. An exec-based trigger must name a container that actually ships the binary it calls. Verify the image's contents (an `exec` probe of the exact path) before the first scheduled run, not after the first failure page.
2. The first run of any new CronJob is a test. Watch it: this backup failed on its first night and sat unreported for half a day.
3. Nightly-path images belong on a first-party registry. A pull stall does not just delay the job; it silences the failure alert for as long as it lasts.

## Evidence

- The reproduced exec error, quoted in Cause, 2026-11-29: identical to what both Job attempts hit.
- Probe of the 8 plausible shell and signal paths in the running container: all `no such file or directory`.
- Job `tuwunel-backup-29932063`: `BackoffLimitExceeded`, duration about 12 hours, pod events cleaned; the Job object stayed inside its `ttlSecondsAfterFinished` window, holding the alert open until an operator removed it.
- `kubectl get deploy tuwunel -o jsonpath` for the env: `TUWUNEL_ADMIN__SIGNAL_EXECUTE=["server backup-database"]` and `TUWUNEL_DATABASE__BACKUP__PATH=/var/lib/tuwunel-backups` were set and correct; only the delivery of the signal was broken.
- Backup volume `tuwunel-backup-ssd`: mounted and writable, empty until the fix.
- The image config of `registry.k8s.io/kubectl:v1.37.3` (amd64 manifest `de84ea10`): `Entrypoint: ['/bin/kubectl']`, no shell, which set the `args` form of the new job command.
