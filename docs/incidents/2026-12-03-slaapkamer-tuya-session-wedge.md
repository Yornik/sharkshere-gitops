# The slaapkamer air conditioner refused every local poll for 3 hours

**Date:** 2026-12-03
**Component:** `smartlife-exporter`, unit `slaapkamer` (Olimpia Splendid Unico EVO, Tuya protocol 3.4)
**Severity:** the alert `SmartlifeUnitNotReachable` fired for about 3 hours. The dashboard lost the slaapkamer panels for that time. The woonkamer unit and every other workload were unaffected. The unit itself kept heating.

## Effect

The unit answered its last successful poll at 10:10:40 UTC. From the next poll on, the exporter logged the same line every 30 seconds:

```text
poll of slaapkamer failed: Check device key or version
```

Prometheus showed `smartlife_ac_scrape_success` 0 for slaapkamer and 1 for woonkamer. The alert fired at 10:12:17 UTC. Two exporter pod restarts (12:52 and 12:55 UTC) changed nothing. The Tuya cloud saw the unit as online and heating the whole time: switch on, mode heat, setpoint 16 °C, room temperature 21 °C.

## Cause

The Wi-Fi module of the unit wedged its local session state. The failure pattern is a known flaw of Tuya protocol 3.4 firmware:

- The exporter, and a throwaway probe pod, each opened a fresh TCP connection to port 6668. The unit accepted every connection.
- The unit answered no session key negotiation start frame. The read returned an empty buffer: the unit closed the connection. Both the 3.4 and the 3.5 dialect failed the same way.
- tinytuya reports this state as `Err 914`, `Check device key or version`. The message is misleading here: the key was correct.

The stored key, the IP and the protocol version were verified correct from two independent sources:

- The Tuya IoT cloud device list reported the same local key.
- The unit's own UDP discovery broadcast (global Tuya UDP key, readable from a host-network pod on the LAN) reported version 3.4 and the same local key.

The other causes in the runbook were excluded one by one: the unit was powered on and heating, so "powered off at the wall" was wrong; woonkamer polled clean throughout, so no network restart; the broadcast confirmed the configured IP, so no DHCP change; the key matched, so no rotation; the failure outlasted the app force-close, so the phone app held no socket. The first check in the alert description, "powered off on purpose", points the wrong way for this class: a powered-off unit cannot accept the TCP connection at all.

## Correction

A power cycle at the wall: off, 30 seconds, back on. The module rejoined the Wi-Fi, and the first poll after it succeeded at 13:17 UTC. The alert cleared itself on that poll. No manifest, secret or configuration change was needed.

## Prevention

1. [PR 6](https://github.com/Yornik/smartlife-exporter/pull/6) in the exporter backs off the poll after consecutive failures: the first failure keeps the 30 s cadence, every further failure doubles the wait up to `TUYA_BACKOFF_MAX_SECONDS` (600 s), and a success resets the wait. The community evidence ties repeated connect and negotiate cycles to triggering and prolonging the wedge, and documents a device that recovered on its own after quiet time. The evidence is suggestive, not conclusive.
2. The runbook gains a decision row and a section for this failure mode, so the next occurrence is a lookup: unit on, key verified, negotiation fails at step 1, then a power cycle is the remedy.
3. If wedges recur despite the backoff, put the unit behind a smart plug for a remote power cycle. Not planned today.

## Evidence

- Exporter logs: `poll of slaapkamer failed: Check device key or version` every 30 s from 10:10:40 to 13:16:24 UTC; no failure line for woonkamer in the same window.
- `smartlife_ac_last_success_timestamp_seconds`: slaapkamer 1796292680 (10:10:40 UTC), woonkamer current.
- Debug probe (tinytuya 1.21.2, the current release, from a pod in the cluster): `session key negotiation failed on step 1`, `_recv_all(): no data? b''`, Err 914, for version 3.4 and 3.5. A 3.3 attempt got connect refused, the known rate limit of a hammered Tuya module.
- UDP broadcast from the unit: id `bf49853d549ff1d0c9uhwf`, ip `192.168.1.131`, version 3.4, local key identical to the stored key and the cloud key.
- Tuya cloud: `getconnectstatus` true; `getstatus` switch on, `temp_set` 16, `temp_current` 21, mode heat. The device log API answered `40000309` (rate limit), so a firmware update event stayed unconfirmed.
- Two `kubectl rollout restart` runs of the exporter changed nothing; the wedge sat in the unit, not in the pod.
- Recovery: power cycle at about 13:16 UTC, first success 13:17 UTC, `smartlife_ac_scrape_success` 1, no smartlife alerts active.
