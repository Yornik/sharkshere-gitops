# Mazda 6e bridge

The `mazda6e-bridge` Application connects to the Mazda 6e cloud API and exports vehicle state to Prometheus. Grafana shows the data on the "Mazda 6e" dashboard. This runbook covers setup, troubleshooting, alert response and credential rotation.

| Item | Value |
|---|---|
| Manifests | `manifests/mazda6e-bridge/` |
| Alerts | `manifests/monitoring/prometheusrule-mazda6e.yaml` |
| Namespace | `monitoring` |
| Image | `ghcr.io/yornik/mazda6e-grafana-bridge` |
| Source | [`Yornik/mazda6e-grafana-bridge`](https://github.com/Yornik/mazda6e-grafana-bridge) |
| Secret | `mazda6e-api`, from `manifests/mazda6e-bridge/mazda6e-api-secret.enc.yaml` |
| Metrics | `:9120/metrics`, scraped every 60 s. From `v1.3.0`, the bridge uses read-only MQTT 5 push with 15-minute HTTPS reconciliation and 120 s HTTPS fallback polling. The scrape removes the `pod` and `instance` labels, so series continue after a pod restart. |

The bridge reads data only. It cannot lock, unlock or control the car. CI in the source repository rejects any code that calls a write endpoint or publishes to a non-login MQTT topic.

WARNING: The Secret holds the Mazda email, the password and a verified device ID. Together they give a full login to the Mazda account. Anyone with all three can start climate control, flash the lights or change the charge limit from other software. Keep the values in the SOPS file only.

## Decision table

| Symptom or alert | Scenario | Section |
|---|---|---|
| `Mazda6eScrapeFailed` fires | Pod runs, but Mazda polls fail past 75 minutes | [Mazda6eScrapeFailed](#mazda6escrapefailed) |
| `Mazda6eExporterNoData` fires | Pod stopped or Prometheus scrape failed | [Mazda6eExporterNoData](#mazda6eexporternodata) |
| `Mazda6eTireWarning` fires | Car reports a low-pressure or generic tire warning | [Mazda6eTireWarning](#mazda6etirewarning) |
| `Mazda6eMqttDisconnected` fires | MQTT 5 push session dropped; HTTPS fallback runs | [Mazda6eMqttDisconnected](#mazda6emqttdisconnected) |
| `Mazda6eDoorOpen` fires | Door or trunk open for 15 minutes while parked and off | [Mazda6eDoorOpen](#mazda6edooropen) |
| `Mazda6eWindowOpen` fires | Window open for 15 minutes while parked and off | [Mazda6eWindowOpen](#mazda6ewindowopen) |
| `Mazda6eUnlocked` fires | Car unlocked for 15 minutes while parked and off | [Mazda6eUnlocked](#mazda6eunlocked) |
| `Mazda6eTirePressureLow` fires | Tire pressure below 2.2 bar (220 kPa) for 15 minutes | [Mazda6eTirePressureLow](#mazda6etirepressurelow) |
| `Mazda6eBatteryLow` fires | Battery below 15% and not charging for 2 hours | [Mazda6eBatteryLow](#mazda6ebatterylow) |
| `Mazda6eChargingPaused` fires | Charging paused while plugged in for 15 minutes | [Mazda6eChargingPaused](#mazda6echargingpaused) |
| `Mazda6eOffline` fires | Car offline from the Mazda cloud for 6 hours | [Mazda6eOffline](#mazda6eoffline) |
| Log shows auth or connection errors | Device verification, bad password or cloud outage | [Problems](#problems) |
| Password changed or Secret leaked | Rotate credentials in SOPS and restart pod | [How to replace the credentials](#how-to-replace-the-credentials) |
| New Mazda account or device ID | Verify device ID and create Secret | [How to set up the bridge from the start](#how-to-set-up-the-bridge-from-the-start) |
| Image pull fails on a new tag | Release PR or GHCR visibility | [If the image does not exist](#if-the-image-does-not-exist) |

## Alerts

### Mazda6eScrapeFailed

`mazda6e_scrape_success` has stayed at `0` for 75 minutes. That clears one full 60-minute `AUTH_BACKOFF_SECONDS` cycle.

1. Read the pod log:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring logs deploy/mazda6e-bridge --tail=50
   ```

2. Match the error line in [Problems](#problems).
3. If the Secret changed, restart the pod after ArgoCD syncs:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/mazda6e-bridge
   ```

4. Confirm `polled 1 of 1 vehicle(s)` appears in the log.

### Mazda6eExporterNoData

Prometheus has stored no `mazda6e_scrape_success` sample for 75 minutes.

1. Check pod status and recent events:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring get pods -l app.kubernetes.io/name=mazda6e-bridge
   kubectl --context yornik-sharkshere -n monitoring describe deploy/mazda6e-bridge
   ```

2. Check previous crash logs if the pod restarted:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring logs deploy/mazda6e-bridge --previous --tail=50
   ```

3. Verify the `mazda6e-bridge` ServiceMonitor target is `UP` in Prometheus.

### Mazda6eTireWarning

`mazda6e_tire_warning_code` is above `0` on at least one wheel for 15 minutes. Code `2` means low tire pressure. Code `1` means an undocumented warning code from the car.

1. Open the "Mazda 6e" dashboard in Grafana.
2. Check the "Tire warnings" and "Tire pressure" panels for the affected wheel.
3. Inspect the tire physically before driving.
4. Confirm the alert clears when `mazda6e_tire_warning_code` returns to `0`.

### Mazda6eMqttDisconnected

`mazda6e_mqtt_connected` has stayed at `0` for 75 minutes while HTTPS polling still succeeds. Periodic HTTPS polling still updates metrics every 120 s, except `rear_window_heater`.

1. Read the pod log for MQTT bootstrap or disconnect lines:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring logs deploy/mazda6e-bridge --tail=50
   ```

2. Confirm cluster egress reaches `ca-m.iov.changanauto.com.de` on TCP port 443 and the broker host on TCP port 8883.
3. If the Mazda cloud had a brief outage, the bridge reconnects automatically with backoff.
4. To disable MQTT push permanently, set `ENABLE_MQTT: "false"` in `manifests/mazda6e-bridge/deployment.yaml` and remove `Mazda6eMqttDisconnected` from `manifests/monitoring/prometheusrule-mazda6e.yaml` in the same pull request.

### Mazda6eDoorOpen

A door or the trunk stayed open for 15 minutes while the car is parked with power off.

1. Check the "Doors & trunk" panel on the "Mazda 6e" dashboard.
2. Check the car physically and close the door or trunk.
3. Confirm the alert clears after the car reports closed.

### Mazda6eWindowOpen

A window stayed open for 15 minutes while the car is parked with power off.

1. Check the "Windows" panel on the "Mazda 6e" dashboard.
2. Check the car and close the window in the car or the Mazda app.
3. Confirm the alert clears after the car reports closed.

### Mazda6eUnlocked

The driver or passenger side stayed unlocked for 15 minutes while the car is parked with power off.

1. Check the "Locks" panel on the "Mazda 6e" dashboard.
2. Lock the car in the Mazda app or at the car.
3. Confirm the alert clears after the car reports locked.

### Mazda6eTirePressureLow

One tire reported pressure below 220 kPa (2.2 bar) for 15 minutes. This backs up `Mazda6eTireWarning`.

1. Check the "Tire pressure" panel on the "Mazda 6e" dashboard.
2. Inspect the tire and inflate it before driving.
3. Confirm the alert clears when pressure rises above 220 kPa.

### Mazda6eBatteryLow

Battery state of charge stayed below 15% and not charging for 2 hours.

1. Check the "State of charge" and "Plug & charge state" panels on the "Mazda 6e" dashboard.
2. Plug the car into a charger.
3. Confirm the alert clears when charging starts or SoC reaches 15%.

### Mazda6eChargingPaused

A charge cable is connected, but `chargeStatus` reports `paused` for 15 minutes.

1. Check the charger status or charging app for a fault or stop event.
2. Check the Mazda app for a charge schedule or limit.
3. Resume charging or unplug the cable.

### Mazda6eOffline

The exporter polls Mazda normally, but the car reports `connectStatus` `0` for 6 hours.

1. Check whether the car is parked in an underground garage or low-signal area.
2. Wake or check the car in the Mazda app.
3. If the car is parked outside with good signal, check the 12 V battery.

## How to set up the bridge from the start

The operator activated the bridge on 2026-10-13. The encrypted Secret lives in git. Do this procedure again only for a new Mazda account or a new device ID. To change the password only, see [How to replace the credentials](#how-to-replace-the-credentials).

Prerequisites:

- The target image tag exists in GHCR (for example `v1.3.0`). See [If the image does not exist](#if-the-image-does-not-exist).
- Docker and `sops` on your computer.
- The Mazda app account that has the car.

### 1. Make a device ID

1. Run this command:

   ```sh
   python3 -c 'import uuid; print(uuid.uuid4())'
   ```

2. Write down the output. This is `MAZDA_DEVICE_ID`.

CAUTION: Do not change the device ID after step 2. A new device ID needs a new email code, and the bridge stops polling until you verify it.

### 2. Verify the device ID

Mazda sends a six-digit code by email the first time a device ID logs in. Do this step on your computer.

1. Set the 3 values in your shell:

   ```sh
   export MAZDA_EMAIL='you@example.com'
   export MAZDA_PASSWORD='your-mazda-app-password'
   export MAZDA_DEVICE_ID='the-uuid-from-step-1'
   ```

2. Run the verification:

   ```sh
   docker run --rm -it \
     -e MAZDA_EMAIL -e MAZDA_PASSWORD -e MAZDA_DEVICE_ID \
     ghcr.io/yornik/mazda6e-grafana-bridge:v1.3.0 verify-device
   ```

3. Find the code in the email from Mazda.
4. Type the code at the prompt.

Expected result: `Device verified. Keep MAZDA_DEVICE_ID unchanged from now on.`

NOTE: If the output says `already verified`, the device ID works already. Continue with step 3.

### 3. Test the real Mazda API

This step proves that the login and the data work before the cluster depends on them.

1. Start the bridge on your computer:

   ```sh
   docker run --rm -d --name mazda6e-test -p 9120:9120 \
     -e MAZDA_EMAIL -e MAZDA_PASSWORD -e MAZDA_DEVICE_ID \
     ghcr.io/yornik/mazda6e-grafana-bridge:v1.3.0
   ```

2. Wait 10 seconds.
3. Read the log:

   ```sh
   docker logs mazda6e-test
   ```

4. Read the metrics:

   ```sh
   curl -s localhost:9120/metrics | grep -E '^mazda6e_(scrape_success|mqtt_connected|battery_soc_percent|range_km)'
   ```

5. Stop the test container:

   ```sh
   docker stop mazda6e-test
   ```

Expected result: the log shows `polled 1 of 1 vehicle(s)` and `MQTT push connected`. The metrics show `mazda6e_scrape_success 1.0`, `mazda6e_mqtt_connected 1.0` and the battery charge of the car.

If the result differs, see [Problems](#problems).

### 4. Put the values in the Secret

CAUTION: Do not write a new plain file over `mazda6e-api-secret.enc.yaml`. The file lives in git and holds the encrypted login. Edit it with `sops`. `sops` decrypts the file into a temporary copy and encrypts it again when you save.

1. Open the file:

   ```sh
   sops manifests/mazda6e-bridge/mazda6e-api-secret.enc.yaml
   ```

2. Set `MAZDA_EMAIL`, `MAZDA_PASSWORD` and `MAZDA_DEVICE_ID` under `stringData`.
3. Save the file.
4. Close the editor.
5. Check that the values stay encrypted:

   ```sh
   grep -c 'ENC\[' manifests/mazda6e-bridge/mazda6e-api-secret.enc.yaml
   ```

   Expected result: a number greater than 0. Each value starts with `ENC[`.

6. Clear the plain values from your shell:

   ```sh
   unset MAZDA_EMAIL MAZDA_PASSWORD MAZDA_DEVICE_ID
   ```

NOTE: If the file does not exist, `sops` creates it and opens an example. Replace the example with a Secret named `mazda6e-api` in namespace `monitoring`, with the 3 keys under `stringData`. `sops` encrypts it when you save. The rule in `.sops.yaml` matches the `.enc.yaml` name.

### 5. Deploy

1. Commit the encrypted file.
2. Open a pull request.
3. Make sure that CI is green.
4. Merge the pull request.
5. Make sure that the Application reports Synced and Healthy in ArgoCD.
6. Restart the pod. The pod reads the Secret when it starts:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/mazda6e-bridge
   ```

### 6. Check the bridge in the cluster

1. Read the log of the pod:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring logs deploy/mazda6e-bridge
   ```

2. Open the "Mazda 6e" dashboard in Grafana.

Expected result: the log shows `polled 1 of 1 vehicle(s)` and `MQTT push connected`. The "Last poll" panel shows OK and "MQTT push" shows Connected.

## Problems

| Log line | Cause | Correction |
|---|---|---|
| `this MAZDA_DEVICE_ID is not verified yet` | The device ID in the Secret needs email verification. | Do [step 2](#2-verify-the-device-id) with the device ID from the Secret. Then restart the pod. |
| `login refused (code …)` | The email or the password is wrong. | Replace the Secret. See [How to replace the credentials](#how-to-replace-the-credentials). |
| `failed to list vehicles: … HTTP 5xx` | The Mazda cloud has a problem. | No action. The bridge tries again at the next poll. |
| `failed to list vehicles: … ConnectionError` | The pod cannot reach the Mazda cloud. | Check the egress of the cluster to `cma-m.iov.changanauto.com.de`. |
| `MQTT unavailable (…); falling back to HTTPS polling` | MQTT bootstrap or TLS broker connection failed. | Check egress to `ca-m.iov.changanauto.com.de:443` and TCP port `8883`. HTTPS polling continues automatically. |

NOTE: After a refused login, the bridge waits 1 hour before it tries the password again. This prevents a lockout of the Mazda account. After a correction, restart the pod to try at once:

```sh
kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/mazda6e-bridge
```

## How to replace the credentials

Do this if you change the Mazda password, or if the credentials leaked.

1. If the credentials leaked, change the Mazda password in the Mazda app first.
2. If the control PIN can also have leaked, change the control PIN in the Mazda app.
3. Edit the encrypted file:

   ```sh
   sops manifests/mazda6e-bridge/mazda6e-api-secret.enc.yaml
   ```

4. Change the values.
5. Save the file. `sops` encrypts it again.
6. Open a pull request with the change.
7. Merge the pull request.
8. Restart the pod:

   ```sh
   kubectl --context yornik-sharkshere -n monitoring rollout restart deploy/mazda6e-bridge
   ```

NOTE: Keep the same device ID if it did not leak. Then no new email code is necessary.

## If the image does not exist

The image comes from release-please in the source repository. Release-please opens a release pull request. The merge of that pull request builds and pushes the image.

1. In the source repository, open Settings, then Actions, then General.
2. Enable "Allow GitHub Actions to create and approve pull requests".
3. Run the failed `release-please` workflow again.
4. Merge the release pull request that release-please opens.
5. Make sure that the package `mazda6e-grafana-bridge` in GHCR is public. If it is private, the cluster cannot pull the image.
