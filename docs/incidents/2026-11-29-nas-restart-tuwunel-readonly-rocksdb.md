# A NAS restart turned tuwunel's RocksDB read-only, and Matrix went down while every database stayed up

**Date:** 2026-11-29
**Component:** `matrix` namespace: `tuwunel` (data on `tuwunel-data`, `truenas-ssd-iscsi`), `heisenbridge`
**Severity:** Matrix was read-only or down for about 55 minutes for one user. No data loss. The 4 CNPG clusters came back without any repair, for the first time.

## Effect

An operator restarted the NAS at night, with the 4 CNPG clusters hibernated first. The databases came through clean. The `matrix` namespace did not: it was not on the stop list of [the checklist of 2026-11-01](2026-11-01-truenas-27-update-readonly-pv-again.md), because tuwunel was deployed 4 days earlier and nobody added it to the table of iSCSI clients.

Element reported `Connectivity to the server has been lost` from 01:07:37 UTC. The homeserver answered reads, so the greeting test (`hewwo from tuwunel woof!`) at 01:04:41 passed, but every write returned HTTP 500 and Element queued the messages.

tuwunel panicked per request, from 01:01:27 UTC:

```
database insert error: I/O error: While open a file for appending:
/var/lib/tuwunel/002654.log: Read-only file system
```

`heisenbridge` had restarted 12 times since 2026-11-28 12:20 UTC. After the repair it came up clean; its remaining error is an unrelated room-power-level question for `m.room.topic`.

## Cause

The checklist of 2026-11-01 says: stop every iSCSI client before a NAS restart, because a NAS outage longer than the 120 second iSCSI recovery timeout fails the queued I/O, and ext4 mounts with `errors=remount-ro`, so the kernel makes the filesystem read-only. A read-only ext4 never turns read-write by itself.

The operator ran that checklist, but only the part the checklist names: the 4 CNPG clusters. The checklist's client table was written on 2026-11-01 and lists 3 namespaces. The `matrix` namespace deployed `tuwunel` on 2026-11-25 with a 5 GiB zvol on `truenas-ssd-iscsi` for RocksDB. It writes on every message and event. Nobody updated the table, so the stop list missed it.

The sequence:

| Time (UTC) | Event |
|---|---|
| 00:40 | `cnpg.io/hibernation=on` on the 4 clusters. The operator took about 5 minutes to stop all 12 instances. |
| 00:47:01 | Verified: 0 database pods, all 4 annotations `on`. |
| 00:53:30 | NAS down: the UI answered 502 through the tailnet proxy, the CSI controllers crash-looped. |
| 00:55 | NAS up again. `cnpg hibernate off` on the 4 clusters. |
| 00:57:06 | All 12 instances `2/2`, all 4 clusters `Cluster in healthy state`. Hibernation shut every instance down cleanly, so the restart was a fast one. |
| 01:04:41 | Element reached the server. Reads worked. |
| 01:01:27 to 01:07 | tuwunel write attempts panicked on the read-only mount. |
| 01:52 | `kubectl -n matrix rollout restart deploy/tuwunel deploy/heisenbridge`. |
| 01:55 | Both pods `1/1` on a fresh read-write mount. 0 read-only lines since. |

The gap in the checklist: it says "Use hibernation for CNPG, not fencing" and it lists CNPG clients, but tuwunel is not CNPG. It is a single Deployment with a RocksDB zvol. Scaling it to 0 for the length of the restart would have prevented the whole thing.

## Correction

```bash
kubectl -n matrix rollout restart deploy/tuwunel deploy/heisenbridge
```

The pod delete forces the kubelet to unmount the zvol and log the iSCSI session out and in again. The fresh mount is read-write; ext4 replays its journal. Both pods were `1/1` in 45 seconds with 0 read-only lines after.

This is the same repair the 2026-11-01 incident used, applied before it was needed twice.

## Prevention

1. The stop list of the NAS checklist must cover every iSCSI client, not only CNPG. Add to the checklist and to the client table:

   | Namespace | Mounts an iSCSI volume | Stop step |
   |---|---|---|
   | `matrix` | `tuwunel` (RocksDB on `tuwunel-data`) | `kubectl -n matrix scale deploy tuwunel --replicas=0` |
   | `matrix` | `heisenbridge` (SQLite) | scale to 0 with it, or accept the restart loop |

   `kubectl -n matrix scale deploy tuwunel --replicas=0` before the NAS goes down; scale back to 1 after.

2. A search that finds the clients for the next operator, so the table cannot rot again:

```bash
kubectl --context yornik-sharkshere get pvc -A -o json \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); [print(p["metadata"]["namespace"], p["spec"]["storageClassName"], p["metadata"]["name"]) for p in d["items"] if "iscsi" in (p["spec"].get("storageClassName") or "")]'
```

   On 2026-11-29 this lists 14 PVCs; `matrix/tuwunel-data` is the only one outside `gitlab`, `openproject`, `shared-pg` and `soiree`.

3. Two checklist items are now proven, not open. The `cnpg.io/hibernation` annotation survived ArgoCD self-heal the whole cycle, and hibernation with no ArgoCD pause and no manual scale-down of the web services produced 0 read-only lines in the 4 clusters. The 2026-11-01 "Open items" list can drop both.

4. The NAS restart of 2026-11-29 was shorter than the 3 minutes of 2026-11-01. No CNPG pod saw a single read-only line this time. Hibernation first is what made the difference.

## Not this incident

The `HomeConnectApplianceOffline` alert fired twice in the same night for appliances that were online. That is a bug in the exporter gauge, not in storage; it is fixed in [Siemens-home-connect-exporter pull request 10](https://github.com/Yornik/Siemens-home-connect-exporter/pull/10) and has its own write-up.

## Evidence

- tuwunel log, 01:01:27 UTC: `database insert error: I/O error: While open a file for appending: /var/lib/tuwunel/002654.log: Read-only file system`, repeated per request; `tuwunel_router::request: request complete, method: POST, uri: /_matrix/client/v3/user/{user}/filter, status: 500`.
- Element, 01:07:37 UTC: `Connectivity to the server has been lost. Sent messages will be stored until your connection has returned.`
- PVC: `matrix/tuwunel-data`, 5 GiB, storage class `truenas-ssd-iscsi`, `Bound` to `pvc-8a5c37a9-608f-4f24-81b2-f201caa4d183`.
- `kubectl cnpg hibernate on` needed plugin v1.30.2 (installed from the operator release; the old `cloudnative-pg/kubectl-cnpg` repository is gone). The operator then took about 5 minutes to stop the last pods.
- The NAS UI through the tailnet proxy answered `502` at 00:53:30 and `302` to `/ui/` at 00:55. The REST paths under `/api/v2.0/` answered 404 during and after the boot, so the checklist's API probe needs the UI status instead: `curl -sk https://nas.hedgehog-wage.ts.net/api/v2.0/system/state` does not work through that proxy.
- After the repair: 0 read-only lines in both containers over 30 minutes; all 4 clusters `3/3` and `Cluster in healthy state`; last WAL archive 00:46:41 UTC, archiver resumed after the wake.
