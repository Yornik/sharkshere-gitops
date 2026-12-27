# Disk cleanup deleted the live uptime-kuma-exporter binary and a reboot stopped metrics scrapes for 71 minutes

**Date:** 2026-12-27

**Component:** `uptime-kuma-exporter.service` on host `hermes`, `monitoring/kuma-metrics`

**Severity:** Warning (Prometheus lost Uptime Kuma metrics for about 71 minutes; Uptime Kuma kept probing; no data loss)

## Effect

Between `20:10:42Z` and `21:21:15Z` on `2026-12-27`, Prometheus could not scrape `monitoring/kuma-metrics`. The `kuma-exporter` target stayed `down`, and `TargetDown` fired from `20:10:54Z`.

Scrapes returned `connection refused` through the Tailscale egress proxy `tailscale/ts-kuma-metrics-tcnzv-0`. The proxy logged `got RST by peer` from `100.115.104.42:9108`.

On host `hermes`, `uptime-kuma-exporter.service` stayed in `activating (auto-restart)` with exit code `203/EXEC`. The restart counter reached `804` before recovery. Uptime Kuma itself kept running, so monitor probes and history had no gap.

## Cause

Two conditions combined:

1. **The systemd unit executed directly from a Cargo build directory.** `/etc/systemd/system/uptime-kuma-exporter.service` set `ExecStart` to `/home/yornik/uptime-kuma-exporter/target/release/uptime-kuma-exporter`. No separate installed copy existed.
2. **A disk cleanup deleted that `target/` directory.** At `20:50:55Z` on `2026-12-26`, a cleanup command ran `rm -rf /home/yornik/uptime-kuma-exporter/target` alongside rebuildable caches.

Because the service had run since `2026-12-25T04:30:29Z`, Linux kept serving the process from the unlinked inode in memory. The host stayed healthy for about 24 hours. At `20:10:11Z` on `2026-12-27`, the operator ran `sudo reboot`. After boot at `20:10:42Z`, systemd could not locate the deleted binary and restarted the unit every 5 seconds.

## Correction

1. Rebuilt the binary in `/home/yornik/uptime-kuma-exporter` with `cargo build --release --locked`.
2. Installed the binary to `/usr/local/bin/uptime-kuma-exporter` with mode `0755` and owner `root:root`.
3. Changed `ExecStart` in `/etc/systemd/system/uptime-kuma-exporter.service` to `/usr/local/bin/uptime-kuma-exporter`.
4. Ran `systemctl daemon-reload`, `systemctl reset-failed uptime-kuma-exporter.service`, and `systemctl restart uptime-kuma-exporter.service` at `21:21:15Z`.
5. Verified `http://100.115.104.42:9108/healthz` returned HTTP `200` and `/metrics` returned HTTP `200` with `56777` bytes.
6. Verified Prometheus scraped `kuma-exporter` as `up` at `21:21:53Z` in `0.202s` and cleared `TargetDown`.

This correction is a host-only action because `uptime-kuma-exporter.service` is not yet managed in Ansible.

## Prevention

1. The installed binary now lives in `/usr/local/bin/uptime-kuma-exporter`, outside any `target/` directory. Future Cargo cache cleanups cannot delete the live executable.
2. Do not run a systemd service directly from a build directory such as `target/release/`. Always install the binary to a system path first.
3. Before deleting a build directory during disk cleanup, check `/etc/systemd/system/` and running processes for paths inside it.
4. Follow-up: move `uptime-kuma-exporter.service` and binary installation into a `hermes-ansible` role so the unit path is declarative.

## Evidence

Directory modification time showing when `target/` was removed:

```text
  File: /home/yornik/uptime-kuma-exporter
Modify: 2026-12-26 20:50:55.378124266 +0000
Change: 2026-12-26 20:50:55.378124266 +0000
```

Previous boot log showing the process ran continuously until the reboot:

```text
Dec 25 04:30:29 hermes systemd[1]: Started uptime-kuma-exporter.service - Uptime Kuma Prometheus exporter.
Dec 27 20:10:12 hermes systemd[1]: Stopping uptime-kuma-exporter.service - Uptime Kuma Prometheus exporter...
Dec 27 20:10:12 hermes systemd[1]: uptime-kuma-exporter.service: Consumed 5.248s CPU time over 2d 15h 39min 42.654s wall clock time, 7.8M memory peak, 488K memory swap peak.
```

Reboot trigger and first `203/EXEC` failure:

```text
Dec 27 20:10:11 hermes sudo[401019]: yornik : TTY=/dev/pts/0 ; PWD=*** ; USER=root ; COMMAND=/usr/sbin/reboot
Dec 27 20:10:42 hermes systemd[1]: Started uptime-kuma-exporter.service - Uptime Kuma Prometheus exporter.
Dec 27 20:10:42 hermes (uptime-kuma-exporter)[1798]: uptime-kuma-exporter.service: Unable to locate executable '/home/yornik/uptime-kuma-exporter/target/release/uptime-kuma-exporter': No such file or directory
Dec 27 20:10:42 hermes systemd[1]: uptime-kuma-exporter.service: Main process exited, code=exited, status=203/EXEC
```

Last failure before recovery:

```text
Dec 27 21:21:02 hermes systemd[1]: uptime-kuma-exporter.service: Scheduled restart job, restart counter is at 804.
```

Recovery verification on host `hermes`:

```text
ExecStart=/usr/local/bin/uptime-kuma-exporter
Active: active (running) since Sun 2026-12-27 21:21:15 UTC
healthz HTTP 200
metrics HTTP 200, 56777 bytes
```

Recovery verification from Prometheus API:

```text
Target: [('kuma-exporter', 'up', '', '2026-12-27T21:21:53.799904871Z', 0.201556338)]
Alerts: []
```
