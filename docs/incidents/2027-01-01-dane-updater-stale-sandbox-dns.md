# Two dane-updater runs failed all 4 retries inside broken pod sandboxes

**Date:** 2027-01-01
**Component:** `dane-updater` CronJob in `external-dns`
**Severity:** low. Each failure cleared on the next 15-minute run. TLS and DANE records stayed valid.

## Effect

Job `dane-updater-29980020` ran at `11:00Z` on `2027-01-01`.
All 4 container attempts failed in `read_cache()` before the script reached Cloudflare or any target host.
The Job hit `backoffLimit: 3` and failed.

The exact same failure happened on `2026-12-30`.
Job `dane-updater-29976630` ran at `02:30Z` and failed all 4 attempts with the same error.

No user-facing outage occurred.
The next scheduled run (`dane-updater-29980035` at `11:15Z`) created a new pod and passed in 7 seconds.
All 25 public hostnames stayed cached with `failed=0`.

## Cause

`cronjob-dane-updater.yaml` set `restartPolicy: OnFailure`.
A container restart keeps the same pod sandbox and the same pod IP.
All 4 retries hit the same broken DNS path inside that sandbox:

```text
urllib.error.URLError: <urlopen error [Errno -3] Try again>
socket.gaierror: [Errno -3] Try again
```

Both failed calls resolved `K8S_API_URL = https://kubernetes.default.svc` inside `read_cache()`.
CoreDNS answers `kubernetes.default.svc` directly from the cluster plugin without upstream forwarding.

This is the same failure pattern as [`2026-12-17-hubble-relay-stale-sandbox-dns.md`](2026-12-17-hubble-relay-stale-sandbox-dns.md).
One pod sandbox loses working DNS on its IP, and container restarts repeat the failure.
A fresh pod gets a new sandbox and a new IP and resolves immediately.

The exact packet drop inside each failed sandbox was not recorded.
Both failed pods had already expired under `ttlSecondsAfterFinished: 1800` before inspection.
CoreDNS is not scraped into Loki, so Loki does not hold CoreDNS query logs from either window.

## Correction

Changed `restartPolicy` from `OnFailure` to `Never` in `manifests/external-dns/cronjob-dane-updater.yaml`.
Each `backoffLimit: 3` retry now creates a new pod with a new sandbox and a new pod IP.

The `2027-01-01` incident needed no manual cluster action.
The next scheduled run recovered automatically.
ArgoCD `external-dns` reported `Synced` and `Healthy`.
Only `Watchdog` fired in Prometheus.

## Prevention

1. Use `restartPolicy: Never` on CronJobs that have `backoffLimit > 0` and depend on in-cluster DNS.
2. Check Loki for `Errno -3` and repeat failures on the same pod IP before debugging CoreDNS.
3. Optional follow-up: change the other 11 CronJobs in `manifests/external-dns/` from `OnFailure` to `Never`.
4. Optional follow-up: let `update-tlsa.py` use `KUBERNETES_SERVICE_HOST` to skip DNS for `read_cache()`.

## Evidence

- Loki logs for `external-dns/dane-updater-29980020-hcx2q` (`2027-01-01`, `10.244.3.176`, `talos-5oy-ktd`):
  - `cilium-b6q8w` created endpoint `4011` (`identity=9736`) at `11:00:00.778Z`.
  - All 4 attempts failed with `socket.gaierror: [Errno -3] Try again` at `11:00:06`, `11:00:13`, `11:00:32`, and `11:01:07` UTC.
- Loki logs for `external-dns/dane-updater-29976630-xwq8s` (`2026-12-30`, `10.244.3.108`, `talos-5oy-ktd`):
  - `cilium-b6q8w` created endpoint `1868` (`identity=47368`) at `02:30:00.850Z` and removed it at `02:31:00.225Z`.
  - All 4 attempts failed with `Errno -3` at `02:30:06.724`, `02:30:13.341`, `02:30:33.095`, and `02:31:00.106` UTC.
- Cluster-wide Loki query for `Errno -3` over the previous 7 days returned 8 streams.
  All 8 came from those two `dane-updater` pods (4 streams each).
- Cluster-wide Loki DNS/timeout queries for `2027-01-01 10:59Z-11:03Z` and `2026-12-30 02:29Z-02:33Z` matched only those two pods.
- Both CoreDNS pods (`coredns-9469d8694-6hqqx` at `10.244.2.11` on `talos-3xg-mwx`, `coredns-9469d8694-jjlnc` at `10.244.1.247` on `talos-ako-s53`) stayed `1/1 Running` with `0` restarts over `3d1h`.
- `kubectl -n external-dns get netpol,cnp` returned no resources.
- All 96 of 96 `dane-updater` runs in the last 24 hours ran on `talos-5oy-ktd` (`cilium-b6q8w`).
- `cilium-b6q8w` logged `0` `warn`, `error`, or `fatal` streams in the last 24 hours.
- The `ports=[8472]` transparent DNS proxy auto-detect and `Fallback node addresses updated` lines also appeared on the succeeding `11:15:00Z` run (`dane-updater-29980035-lgmtx`, `10.244.3.65`).
- Node conntrack usage stayed below `0.2%` across all 4 nodes during both windows (`talos-5oy-ktd`: `0.07%` on `2027-01-01 11:00Z`, `0.09%` on `2026-12-30 02:30Z`).
- `dane-updater-29980035-lgmtx` (`11:15Z`) and `dane-updater-29980095` completed `1/1` with `DANE summary (25 hosts): cached=25 seeded=0 updated=0 created=0 failed=0`.
