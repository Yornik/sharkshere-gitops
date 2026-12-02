# smartlife exporter

The `smartlife-exporter` Application polls the 2 Olimpia Splendid air conditioners on the home LAN and serves their state as `smartlife_ac_*` metrics to Prometheus. Grafana shows them on the "Air conditioners" dashboard. This file says what the 2 alerts mean and what to do when one fires.

| Item | Value |
|---|---|
| Manifests | `manifests/smartlife-exporter/` |
| Namespace | `monitoring` |
| Image | `ghcr.io/yornik/smartlife-exporter`, pinned by tag. `v1.0.0` runs from 2026-12-02 ([PR 768](https://github.com/Yornik/sharkshere-gitops/pull/768)). |
| Source | [`Yornik/smartlife-exporter`](https://github.com/Yornik/smartlife-exporter). The README lists every metric and every configuration variable. |
| Devices | `woonkamer` (`bf61695c618e7bdf36gwkk`, `192.168.1.106`) and `slaapkamer` (`bf49853d549ff1d0c9uhwf`, `192.168.1.131`), both protocol 3.4. The list lives in the `smartlife-devices` ConfigMap. |
| Secret | `smartlife-keys`, from `manifests/smartlife-exporter/smartlife-keys-secret.enc.yaml`. It holds `keys_json`, the Tuya local key of each unit, keyed by device id. |
| Metrics | `:8080/metrics`, scraped every 30 s. The scrape removes the `pod` and `instance` labels, so the series continue after a new pod starts. |
| Alerts | 2 rules in `manifests/monitoring/prometheusrule-smartlife.yaml`. They ship before any history exists; revisit the thresholds after about 30 days. |
| Rollout | `Recreate`. The exporter holds 1 TCP socket per unit, and a Tuya unit accepts 1 local TCP connection at a time. |
| Probes | Both read `/healthz`, which answers while the HTTP listener runs. A unit that answers no poll neither restarts the pod nor takes it out of service. The rules watch the data. |
| Dashboard | "Air conditioners", UID `smartlife-ac`, from `manifests/smartlife-exporter/grafana-dashboard.yaml`. |

## Documents

| Document | Read it when |
|---|---|
| [`../tech/monitoring.md`](../tech/monitoring.md) | You need the other exporters, the scrape path or the alert path. |
| [`Yornik/smartlife-exporter`](https://github.com/Yornik/smartlife-exporter) | You change the exporter. The README lists every metric and every environment variable. |
| [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) | You need Grafana or Alertmanager, for example to silence an alert. |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| Alert `SmartlifeUnitNotReachable` fires for one unit. | The unit is powered off at the wall on purpose. | [Unit powered off](#unit-powered-off) |
| Alert `SmartlifeUnitNotReachable` fires for one or both units. | The router or an access point restarted. | [Network restart](#network-restart) |
| Alert `SmartlifeUnitNotReachable` fires after the unit moved. | The DHCP address of the unit changed. | [DHCP address changed](#dhcp-address-changed) |
| Alert `SmartlifeUnitNotReachable` fires after phone setup. | Someone paired the unit again and the local key rotated. | [Key rotation](#key-rotation) |
| Alert `SmartlifeExporterNoData` fires. | The exporter pod runs but its poll thread completed no pass. | [Exporter silent](#exporter-silent) |
| Dashboard values differ from the vendor app display. | The datapoint map does not match this product. | [Verify the datapoint map](#verify-the-datapoint-map) |
| A new unit must appear in the dashboard. | A third air conditioner was installed. | [Add a unit](#add-a-unit) |
| The dashboard shows no data at all. | Planned rollout or scrape problem. | [Health checks](#health-checks) |

## How the poll works

The exporter reads the device list from the `smartlife-devices` ConfigMap and the keys from the `smartlife-keys` Secret. It joins both by device id. A background thread polls each unit every 30 s over TCP port 6668 and keeps 1 socket per unit open between polls.

A Tuya unit accepts one local TCP connection at a time. The OS Home phone app takes that socket while it is open on the LAN. The exporter then reports `smartlife_ac_scrape_success` 0 for that unit and reconnects on a later poll. Short app sessions do not fire an alert: the 1-hour gate absorbs them.

The exporter writes `smartlife_ac_scrape_duration_seconds` on every completed poll, success or failure. It writes `smartlife_ac_last_success_timestamp_seconds` only after a successful poll.

## SmartlifeExporterNoData

No poll pass completed for 1 hour. The exporter runs but stays silent. Follow [Exporter silent](#exporter-silent).

## SmartlifeUnitNotReachable

Unit {{ $labels.unit }} answered no successful poll for over 1 hour. The exporter itself runs. One of 4 causes applies:

- The unit sits powered off at the wall. Follow [Unit powered off](#unit-powered-off).
- The router or an access point restarted. Follow [Network restart](#network-restart).
- The DHCP address of the unit changed. Follow [DHCP address changed](#dhcp-address-changed).
- Someone paired the unit again. Follow [Key rotation](#key-rotation).

## Health checks

Run these with the context of this host.

```bash
kubectl --context yornik-sharkshere -n monitoring get pods -l app.kubernetes.io/name=smartlife-exporter
kubectl --context yornik-sharkshere -n monitoring logs deploy/smartlife-exporter --tail=20
```

The log line `poll of <unit> failed` names the failing unit and the error. The exporter needs no restart for a failing poll: it reconnects by itself.

Query Prometheus through the API proxy:

```bash
kubectl --context yornik-sharkshere get --raw \
  "/api/v1/namespaces/monitoring/services/http:kube-prometheus-stack-prometheus:9090/proxy/api/v1/query?query=smartlife_ac_scrape_success"
```

All units report 1 in a healthy state. Check the scrape target itself with `up{job="smartlife-exporter"}`.

## Unit powered off

An air conditioner can sit powered off at the wall. It answers no poll. This is a normal state, not a fault. `SmartlifeUnitNotReachable` fires after 1 hour and keeps firing until the unit returns.

To accept the state for a season, silence the alert in Alertmanager. See [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) for the interface. Power the unit back on when needed; the alert clears on the first successful poll.

Do not delete the unit from the ConfigMap only to stop the alert. The dashboard loses its history for that unit.

## Network restart

A router or access point restart takes both units off the LAN for minutes. Both `SmartlifeUnitNotReachable` alerts can fire when the outage crosses the 1-hour gate. The units rejoin by themselves: a Tuya module reconnects its Wi-Fi without a new pairing.

Check that both units are back in the UniFi client list. The exporter needs no action.

## DHCP address changed

The exporter addresses each unit by IP. The UniFi gateway holds DHCP reservations for both addresses (2026-12-02): `192.168.1.106` for woonkamer, `192.168.1.131` for slaapkamer. A reservation survives a router restart.

A changed address means the reservation is gone. Find the current address in the UniFi client list (search by MAC), restore the reservation, and confirm the address matches the ConfigMap:

```bash
kubectl --context yornik-sharkshere -n monitoring get configmap smartlife-devices -o jsonpath='{.data.devices_json}'
```

Update `manifests/smartlife-exporter/configmap-devices.yaml` when the reservation points to a different address.

## Key rotation

Pairing a unit again gives it a new local key. The old key in the `smartlife-keys` Secret then stops working. The exporter reports `poll of <unit> failed` with an error from the device and the alert fires after 1 hour.

To fetch a fresh key, run the tinytuya wizard on a machine in the home network:

```bash
pip install tinytuya
python -m tinytuya wizard
```

The wizard asks for the Tuya IoT platform access id and secret and writes `devices.json` with the new keys. Then edit the decrypted secret and re-encrypt it:

```bash
sops manifests/smartlife-exporter/smartlife-keys-secret.enc.yaml
sops encrypt -i manifests/smartlife-exporter/smartlife-keys-secret.enc.yaml
```

Open a pull request with the re-encrypted file. The values print only in your terminal. Do not paste them in chat or in the pull request.

## Exporter silent

`SmartlifeExporterNoData` means no completed poll pass for 1 hour. The chart alerts cover a dead pod. This alert catches a pod that runs while its poll thread hangs.

1. Read the pod logs. The line `poll pass raised` names an unexpected error.
2. Restart the pod. The poll thread starts fresh:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/smartlife-exporter
   ```

3. When the alert fires again, compare the log timestamp of the last poll with the dashboard. An exporter defect is then likely; open an issue in [`Yornik/smartlife-exporter`](https://github.com/Yornik/smartlife-exporter) with the log lines.

## Verify the datapoint map

The exporter maps datapoints by the Tuya `kt` standard: power `1`, mode `2`, setpoint `3`, fan speed `4`, room temperature `20`. The vendor can deviate. Verify after rollout:

1. Open the vendor app and read the state of a unit: on or off, mode, setpoint, fan speed, room temperature.
2. Read the same values from the raw datapoints:

   ```bash
   kubectl --context yornik-sharkshere get --raw \
     "/api/v1/namespaces/monitoring/services/http:kube-prometheus-stack-prometheus:9090/proxy/api/v1/query?query=smartlife_ac_dp"
   ```

3. Compare each raw value with the app display. When a value sits on the wrong metric, the datapoint ids differ.
4. Override the map with `TUYA_DP_JSON` in `manifests/smartlife-exporter/deployment.yaml`. Use `TUYA_MODE_ENUM_JSON` and `TUYA_FAN_ENUM_JSON` for the enum values. The exporter README documents the format. The overrides need no code change.

The raw datapoints stay exported, so a later verification needs no exporter change.

## Add a unit

1. Pair the unit in the vendor app and add it to the Tuya IoT platform (the platform links new devices by itself).
2. Give the unit a DHCP reservation on the UniFi gateway.
3. Run the tinytuya wizard for the new local key.
4. Add the unit to `manifests/smartlife-exporter/configmap-devices.yaml`. Add its key to the `smartlife-keys` secret. See [Key rotation](#key-rotation) for the sops commands.
5. Open a pull request with both changes. The exporter picks the unit up at the next start. The dashboard shows a row for each `unit` label value without an edit.
