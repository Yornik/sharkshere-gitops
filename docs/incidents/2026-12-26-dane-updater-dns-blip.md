# A 20-second DNS blip failed dane-updater-finfra and degraded external-dns

**Date:** 2026-12-26
**Component:** `external-dns` Application (`cronjob/dane-updater-finfra`, and all 39 DNS policy CronJobs)
**Severity:** low. `finfra.party` TLS and DANE stayed valid, but `argocd/external-dns` stayed `Degraded` for about 6 hours and paged the cluster-health cron.

## Effect

`cronjob/dane-updater-finfra` started Job `dane-updater-finfra-29970903` at `03:03:00Z`.
Both attempts failed by `03:03:22Z` with `BackoffLimitExceeded`.
`ttlSecondsAfterFinished: 86400` kept the failed Job object for 24 hours, so ArgoCD marked `external-dns` as `Degraded` until an operator cleared the Job.

No user-facing outage occurred.
The live certificate on `finfra.party` (valid through `2027-02-26`) still matched the published `_443._tcp.finfra.party` TLSA record (`3 1 1 52ff6218...66b31105`).
All 18 subsequent DANE CronJobs from `03:13` to `08:53` UTC succeeded in 5 to 6 seconds.

## Cause

Loki kept the stderr stream of pod `dane-updater-finfra-29970903-7r9k6` after Kubernetes pruned the pod.
Both container attempts (`03:03:06Z` and `03:03:16Z`) failed during `apk add --no-cache curl jq openssl` because `cdn.alpinelinux.org` returned a transient DNS error.

Every DNS policy CronJob under `manifests/external-dns/` set `backoffLimit: 1`.
Kubernetes ran the single retry 10 seconds later inside the same 20-second DNS blip.
The Job then failed and stayed failed for 24 hours.

## Correction

Manual cluster actions performed after verifying the live certificate and TLSA record (recorded here because git cannot express them):

1. Deleted the stale failed Job:

   ```console
   kubectl --context yornik-sharkshere -n external-dns delete job dane-updater-finfra-29970903
   ```

2. Triggered one manual run to confirm recovery:

   ```console
   kubectl --context yornik-sharkshere -n external-dns create job dane-updater-finfra-manual --from=cronjob/dane-updater-finfra
   kubectl --context yornik-sharkshere -n external-dns wait --for=condition=complete job/dane-updater-finfra-manual --timeout=120s
   ```

The manual Job succeeded (`TLSA update succeeded`) and `argocd/external-dns` returned to `Synced` / `Healthy`.

## Prevention

Raised `backoffLimit` from `1` to `3` across all 39 CronJobs in `manifests/external-dns/`.
Three retries give about 70 seconds of exponential backoff (`10s + 20s + 40s`).
That window rides out brief DNS, Alpine CDN, or Cloudflare API blips without degrading ArgoCD.

## Evidence

- Loki log, `03:03:06Z` and `03:03:11Z` (attempt 0): `WARNING: fetching https://cdn.alpinelinux.org/v3.25/main/x86_64/APKINDEX.tar.gz: DNS: transient error (try again later)` and `ERROR: unable to select packages: curl, jq, openssl`.
- Loki log, `03:03:16Z` and `03:03:21Z` (attempt 1): identical DNS transient error.
- `kubectl -n external-dns get jobs`: all 18 subsequent DANE jobs (`03:13` to `08:53` UTC) completed `1/1` in 5 to 6 seconds.
- `dig @1.1.1.1 +short _443._tcp.finfra.party TLSA` matched `openssl s_client` SPKI SHA-256 (`52ff6218b2b40ee4705ec5fa557772588a618f15daf8458acc94a2f266b31105`).
- Manual Job `dane-updater-finfra-manual` completed `1/1` with `TLSA update succeeded`, restoring `argocd/external-dns` to `Healthy`.
