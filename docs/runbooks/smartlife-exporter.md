# smartlife exporter

The `smartlife-exporter` Application polls the 2 Olimpia Splendid air conditioners on the home LAN and serves their state as `smartlife_ac_*` metrics to Prometheus. Grafana shows them on the "Air conditioners" dashboard. This file says what the 2 alerts mean and what to do when an alert fires.

| Item | Value |
|---|---|
| Manifests | `manifests/smartlife-exporter/` |
| Namespace | `monitoring` |
| Image | `ghcr.io/yornik/smartlife-exporter`, pinned by tag. `v1.1.0` runs from 2026-12-03; v1.0.0 shipped 2026-12-02 through [PR 768](https://github.com/Yornik/sharkshere-gitops/pull/768). |
| Source | [`Yornik/smartlife-exporter`](https://github.com/Yornik/smartlife-exporter). The README lists every metric and every configuration variable. |
| Devices | `woonkamer` (`bf61695c618e7bdf36gwkk`, `192.168.1.106`) and `slaapkamer` (`bf49853d549ff1d0c9uhwf`, `192.168.1.131`), both protocol 3.4. The list lives in the `smartlife-devices` ConfigMap. |
| Secret | `smartlife-keys`, from `manifests/smartlife-exporter/smartlife-keys-secret.enc.yaml`. It holds `keys_json`, the Tuya local key of each unit, keyed by device id. |
| Metrics | `:8080/metrics`, scraped every 30 s. The scrape removes the `pod` and `instance` labels, so the series continue after a new pod starts. |
| Alerts | 2 rules in `manifests/monitoring/prometheusrule-smartlife.yaml`. They ship before any history exists; revisit the thresholds after about 30 days. |
| Rollout | `Recreate`. The exporter holds 1 TCP socket per unit, and a Tuya unit accepts 1 local TCP connection at a time. |
| Probes | Both read `/healthz`, which answers while the HTTP listener runs. A unit that answers no poll neither restarts the pod nor takes it out of service. The rules watch the data. |
| Dashboard | 2 dashboards. "Air conditioners", UID `smartlife-ac`, from `manifests/smartlife-exporter/grafana-dashboard.yaml`. "Home climate", UID `dirigera-air`, from `manifests/dirigera-exporter/grafana-dashboard.yaml`: the airco panels next to the air quality panels. |

## Documents

| Document | Read it when |
|---|---|
| [`../tech/monitoring.md`](../tech/monitoring.md) | You need the other exporters, the scrape path or the alert path. |
| [`Yornik/smartlife-exporter`](https://github.com/Yornik/smartlife-exporter) | You change the exporter. The README lists every metric and every environment variable. |
| [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) | You need Grafana or Alertmanager, for example to silence an alert. |
| The "Home climate" dashboard, UID `dirigera-air`, from `manifests/dirigera-exporter/grafana-dashboard.yaml` | You need the airco panels next to the air quality panels. Its source repo is [Yornik/dirigera-grafana-dashboard](https://github.com/Yornik/dirigera-grafana-dashboard). |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| Alert `SmartlifeUnitNotReachable` fires for 1 unit. | The unit is powered off at the wall on purpose. | [Unit powered off](#unit-powered-off) |
| Alert `SmartlifeUnitNotReachable` fires for 1 unit, and the unit is on and controllable in the vendor app. | The local session state of the unit wedged. | [Local session wedge](#local-session-wedge) |
| Alert `SmartlifeUnitNotReachable` fires for both units. | The router or an access point restarted. | [Network restart](#network-restart) |
| Alert `SmartlifeUnitNotReachable` fires after the unit moved. | The DHCP address of the unit changed. | [DHCP address changed](#dhcp-address-changed) |
| Alert `SmartlifeUnitNotReachable` fires after phone setup. | Someone paired the unit again and the local key rotated. | [Key rotation](#key-rotation) |
| Alert `SmartlifeUnitNotReachable` fires, and the phone app was open for hours on the LAN. | The phone app holds the local TCP connection of the unit. | [SmartlifeUnitNotReachable](#smartlifeunitnotreachable) |
| Alert `SmartlifeUnitNotReachable` fires after a unit firmware update. | The protocol version in the ConfigMap does not match the unit. | [Verify the datapoint map](#verify-the-datapoint-map) |
| Alert `SmartlifeExporterNoData` fires. | The exporter pod runs but its poll thread completed no pass. | [Exporter silent](#exporter-silent) |
| Dashboard values differ from the vendor app display. | The datapoint map does not match this product. | [Verify the datapoint map](#verify-the-datapoint-map) |
| A new unit must appear in the dashboard. | The owner installed another unit. | [Add a unit](#add-a-unit) |
| The dashboard shows no data at all. | Planned rollout or scrape problem. | [Health checks](#health-checks) |

## How the poll works

The exporter reads the device list from the `smartlife-devices` ConfigMap and the keys from the `smartlife-keys` Secret. It joins both by device id. A background thread polls each unit every 30 s over TCP port 6668 and keeps 1 socket per unit open between polls. From v1.1.0, a unit that fails consecutive polls waits longer before the next attempt, up to `TUYA_BACKOFF_MAX_SECONDS` (600 s); a success resets the wait. The gauge `smartlife_ac_poll_backoff_seconds` carries the wait.

A Tuya unit accepts 1 local TCP connection at a time. The OS Home phone app takes that socket while it is open on the LAN. The exporter then reports `smartlife_ac_scrape_success` 0 for that unit and reconnects on a later poll. Short app sessions do not fire an alert: the 1-hour gate absorbs them.

The exporter writes `smartlife_ac_scrape_duration_seconds` on every completed poll, success or failure. It writes `smartlife_ac_last_success_timestamp_seconds` only after a successful poll.

## SmartlifeExporterNoData

Prometheus stored no scrape of the exporter for 1 hour. The pod can still run: a hung poll thread before the first pass also stops the samples. Follow [Exporter silent](#exporter-silent).

## SmartlifeUnitNotReachable

The alert names the unit in its summary. That unit answered no poll for 1 full hour. The exporter itself runs. 1 of these 6 causes applies:

- The unit sits powered off at the wall. Follow [Unit powered off](#unit-powered-off).
- The router or an access point restarted. Follow [Network restart](#network-restart).
- The DHCP address of the unit changed. Follow [DHCP address changed](#dhcp-address-changed).
- Someone paired the unit again. Follow [Key rotation](#key-rotation).
- The phone app holds the local TCP connection for hours. Close the app on the phone; the exporter takes the socket back on a later poll.
- The protocol version in the ConfigMap does not match the unit, for example after a firmware update. Follow [Verify the datapoint map](#verify-the-datapoint-map) for the comparison procedure.
- The local session state of the unit wedged, a known flaw of Tuya 3.4 firmware. Follow [Local session wedge](#local-session-wedge).

## Local session wedge

The unit accepts every new TCP connection on port 6668 and then closes it without an answer. The exporter logs `poll of <unit> failed: Check device key or version` on every poll. The message is misleading: the key is correct. The Tuya cloud still sees the unit as online, and the vendor app still controls it through the cloud.

Tuya 3.4 modules can enter this state after a network hiccup. They recover only when the connection attempts stop, or on a power cycle. See [the incident of 2026-12-03](../incidents/2026-12-03-slaapkamer-tuya-session-wedge.md).

Check 3 things before the power cycle, so the runbook stays honest:

1. The vendor app shows the unit on and it answers there. A powered-off unit cannot accept the TCP connection at all.
2. The unit answers a UDP discovery, and the broadcast key matches the Secret. A probe pod in the cluster can read it; the `tuya-udp-probe` method lives in the incident evidence. A key mismatch points to [Key rotation](#key-rotation) instead.
3. A fresh TCP connect succeeds and the session negotiation gets no answer. That is the wedge, not a key problem.

Then power the unit off at the wall for 30 seconds and back on. The first poll after it succeeds, and the alert clears itself. An exporter restart, a re-pair or a Secret change help nothing: the wedge sits in the unit.

From exporter v1.1.0, the exporter backs off after consecutive failures and gives the module quiet time, so it can recover on its own. The gauge `smartlife_ac_poll_backoff_seconds` shows the current wait.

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

A changed address means the reservation is gone.

1. Find the current address in the UniFi client list. Search by MAC address.
2. Restore the reservation for that address.
3. Read the device list the exporter uses:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring get configmap smartlife-devices -o jsonpath='{.data.devices_json}'
   ```

4. Update `manifests/smartlife-exporter/configmap-devices.yaml` when the reservation points to a different address. An env value from a ConfigMap does not reload into a running pod. After the merge, restart the pod:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/smartlife-exporter
   ```

## Key rotation

Pairing a unit again gives it a new local key. The old key in the `smartlife-keys` Secret then stops working. The exporter reports `poll of <unit> failed` with an error from the device and the alert fires after 1 hour.

1. Run the tinytuya wizard on a machine in the home network:

   ```bash
   pip install tinytuya
   python -m tinytuya wizard
   ```

   The wizard asks for the Tuya IoT platform access id and secret and writes `devices.json` with the new keys.

2. Open the encrypted secret with sops. The command decrypts the file for the editor and re-encrypts it on save:

   ```bash
   sops manifests/smartlife-exporter/smartlife-keys-secret.enc.yaml
   ```

3. Copy the new key of the unit from `devices.json` into the editor. Save and close. The values print only in your terminal. Do not paste them in chat or in the pull request.

4. Open a pull request with the re-encrypted file. After the merge, restart the pod. An env value from a Secret does not reload into a running pod:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/smartlife-exporter
   ```

## Exporter silent

`SmartlifeExporterNoData` means Prometheus stored no scrape of the exporter for 1 hour. Check the pod and the scrape first; a hung poll thread is the last suspect.

1. Check the pod:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring get pods -l app.kubernetes.io/name=smartlife-exporter
   ```

   `CrashLoopBackOff` and `ImagePullBackOff` mean a pod problem, not a poll problem. A `CreateContainerConfigError` means a malformed ConfigMap or Secret.

2. Check the scrape:

   ```bash
   kubectl --context yornik-sharkshere get --raw \
     "/api/v1/namespaces/monitoring/services/http:kube-prometheus-stack-prometheus:9090/proxy/api/v1/query?query=up%7Bjob%3D%22smartlife-exporter%22%7D"
   ```

   `up` reading 0 means a scrape problem. `up` reading 1 with this alert firing means the exporter hung before its first poll pass.

3. Read the pod logs. The line `poll pass raised` names an unexpected error.
4. Restart the pod. The poll thread starts fresh:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/smartlife-exporter
   ```

5. When the alert fires again, compare the log timestamp of the last poll with the dashboard. An exporter defect is then likely; open an issue in [`Yornik/smartlife-exporter`](https://github.com/Yornik/smartlife-exporter) with the log lines.

## Verify the datapoint map

The Unico EVO (product `fzawbjqmucsvttvc`) deviates from the Tuya `kt` standard. The verified map ships in the deployment as `TUYA_DP_JSON`. Live data confirmed it on 2026-12-02, together with the tuya-local device config. The map: power `1`, setpoint `2`, room temperature `3`, mode string `4`, fan string `5`. The mode strings of this product are `auto`, `cool`, `dehum`, `fan`, `heat`; `dehum` maps to the common name `dry`. The fan strings are `auto`, `low`, `middle`, `high`; `middle` maps to the common name `medium`. The env REPLACES the default enum of the exporter, so it must carry the full map. A partial map leaves a stale 1 on the previous mode when the unit switches. `dp20` does not exist on this product. A new unit of another product needs the verify steps below.

1. Open the vendor app and read the state of a unit: on or off, mode, setpoint, fan speed, room temperature.
2. Read the same values from the raw datapoints:

   ```bash
   kubectl --context yornik-sharkshere get --raw \
     "/api/v1/namespaces/monitoring/services/http:kube-prometheus-stack-prometheus:9090/proxy/api/v1/query?query=smartlife_ac_dp"
   ```

3. Compare each raw value with the app display. When a value sits on the wrong metric, the datapoint ids differ.
4. Override the map with `TUYA_DP_JSON` in `manifests/smartlife-exporter/deployment.yaml`. Use `TUYA_MODE_ENUM_JSON` and `TUYA_FAN_ENUM_JSON` for the enum values. The exporter README documents the format. The overrides need no code change.
5. Restart the pod after the merge. An env value does not reload into a running pod:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/smartlife-exporter
   ```

The raw datapoints stay exported, so a later verification needs no exporter change.

## Add a unit

1. Pair the unit in the vendor app. The Tuya IoT platform links new devices by itself.
2. Give the unit a DHCP reservation on the UniFi gateway.
3. Run the tinytuya wizard for the new local key.
4. Add the unit to `manifests/smartlife-exporter/configmap-devices.yaml`.
5. Add its key to the `smartlife-keys` secret. See [Key rotation](#key-rotation) for the sops commands.
6. Open a pull request with both changes. An env value does not reload into a running pod. After the merge, restart the pod:

   ```bash
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/smartlife-exporter
   ```

The dashboard needs no edit: every panel shows both units through the `unit` label.
