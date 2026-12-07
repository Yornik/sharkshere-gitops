# Both Tuya units wedged within three hours, and the alert dedup hid the second one

**Date:** 2026-12-06
**Component:** `smartlife-exporter`, units `slaapkamer` and `woonkamer` (Olimpia Splendid Unico EVO, Tuya protocol 3.4), `scripts/cluster-health.py`
**Severity:** no data loss, no cluster outage. The dashboard lost the slaapkamer panels for 23 h 49 m and the woonkamer panels for 22 h 17 m. The units themselves kept their last commanded state. A second unit failure stayed out of the cron report for its whole duration.

## Effect

The slaapkamer unit answered its last successful poll at 2026-12-06 09:22:49 UTC. From the next poll on, the exporter logged the same line as in the wedge incident three days before:

```text
poll of slaapkamer failed: Check device key or version
```

The woonkamer unit followed the same signature at 2026-12-06 12:06:43 UTC. Both units then failed every poll for the next day. The exporter poll backoff (v1.1.1) stretched the poll gap to its 600 s maximum on both units, and neither unit recovered through the quiet time.

The woonkamer failure produced no report. The `sharkshere-cluster-health` cron ran every 11 minutes and stayed silent, while the operator believed only one unit was affected.

## Cause

**The units.** The failure signature is the local session wedge of Tuya 3.4 firmware. It is the same as in [2026-12-03-slaapkamer-tuya-session-wedge.md](2026-12-03-slaapkamer-tuya-session-wedge.md). The unit accepts every TCP connection on port 6668. It closes the connection with no answer to the session negotiation. The exporter error text (`Check device key or version`, tinytuya Err 914) is misleading. A powered-off unit cannot accept the TCP connection at all. The backoff from the December 3 incident reduced the connect-and-negotiate storm. It did not prevent the wedge on either unit.

Both units entered the wedge within three hours of each other. The start times (09:23 and 12:06 UTC) suggest a common trigger, for example a Wi-Fi access point or router event. No log or metric recorded one, so the common cause stays unconfirmed.

**The report gap.** `cluster-health.py` keys every firing alert by `(alertname, namespace, severity)`. Both unit alerts share the name `SmartlifeUnitNotReachable`, the namespace, and the severity. The cron state file saw one key. The output line stayed byte-identical when the woonkamer alert joined. The change-driven delivery saw no change. The runbook table also assumes one unit per event. Its row "fires for both units" maps to a network restart. Its row "fires for 1 unit" maps to a single-unit cause. The real pattern does not fit either row: both units wedged.

## Correction

The operator power-cycled the woonkamer unit at the wall at about 2026-12-07 10:15 UTC. The first successful poll came at 10:23:39 UTC. The slaapkamer unit had already recovered at 09:11:24 UTC, after 23 h 49 m down. The action that recovered slaapkamer is not recorded; a wall power cycle and a self-recovery over the quiet time both fit the telemetry.

After 10:23 UTC both units reported `smartlife_ac_scrape_success` 1 and the exporter logged no failure line. No manifest, secret or configuration change was made.

## Prevention

1. The cron report must keep per-unit detail. `cluster-health.py` must key alert lines by the alert summary or by the unit label, not only by `(alertname, namespace, severity)`. Then a second unit produces a second line and the delivery sees the change. This is a candidate pull request for `scripts/cluster-health.py`.

2. The runbook needs a row for the two-unit wedge. The candidate row: "Alert fires for both units, and the failure signature is Err 914, not connect refused. The cause is the session wedge on both units, not a network restart." The network-restart rows stay for the connect-refused pattern.

3. The backoff did not stop recurrences. The December 3 incident set the threshold: two recurrences trigger the smart plug decision. This incident crosses it. The next step is a smart plug on each unit circuit, so a wedge ends with a remote power cycle in minutes instead of a day.

## Evidence

- Slaapkamer: last success 2026-12-06 09:22:49 UTC, first failure log 09:23:19 UTC, recovery 2026-12-07 09:11:24 UTC (`smartlife_ac_last_success_timestamp_seconds` range query).
- Woonkamer: first failure log 2026-12-06 12:06:43 UTC, last failure log 2026-12-07 10:13:19 UTC, recovery 10:23:39 UTC after the wall power cycle.
- Backoff: `smartlife_ac_poll_backoff_seconds` held at 600 on both units during the outage.
- Cron silence: the `sharkshere-cluster-health` runs on 2026-12-07 (every 11 minutes, all completed) produced no delivery while woonkamer was down; its alert key `(SmartlifeUnitNotReachable, monitoring, warning)` matched the slaapkamer key from 2026-12-06.
- Exporter logs: no failure line for either unit after 10:23 UTC on 2026-12-07.
