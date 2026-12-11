# PancakeSlicer

PancakeSlicer slices 3D models and sends the G-code to the Troodon 2.0
printer. The server runs in namespace `pancakeslicer`, 1 pod, on the
`pancakeslicer-data` PVC. The web UI is tailnet only:
https://pancakeslicer.hedgehog-wage.ts.net.

The engine is the OrcaSlicer C++ core. The server starts 1 engine
process per slice and streams progress to the browser. Upstream:
github.com/ZimengXiong/PancakeSlicer (AGPL-3.0).

| Document | What it holds |
|---|---|
| [`../styleguide.md`](../styleguide.md) | the rules for this file |
| [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) | the other tailnet-only interfaces |
| [`verification.md`](verification.md) | the claim checks of this runbook |
| [`../incidents/2026-10-23-truenas-smb-proxy-default-tag.md`](../incidents/2026-10-23-truenas-smb-proxy-default-tag.md) | why a proxy tag must be right |

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| The web UI does not answer | tailnet proxy not signed, or app down | [Devices and signing](#devices-and-signing) |
| The UI answers, changes return 401 | bearer token wrong or rotated | [Bearer token](#bearer-token) |
| Send fails; Mainsail works on the tailnet | egress proxy or Moonraker auth | [Printer connection](#printer-connection) |
| Send fails; Mainsail also fails | printer or its tailnet link down | [Printer connection](#printer-connection) |
| Slice jobs stay queued | engine stuck or memory limit | [Engine and memory](#engine-and-memory) |
| Print quality breaks at corners | profile drift from printer.cfg | [Printer profile](#printer-profile) |
| Library empty after an incident | data volume lost | [Restore](#restore) |

## Before you merge

CAUTION: Complete these steps before the merge. The operator sets the
tag only at device creation. A later change costs a device replacement
and a new signature. See
[the SMB proxy incident](../incidents/2026-10-23-truenas-smb-proxy-default-tag.md).

1. In the Tailscale admin console, add `tag:pancakeslicer` to
   tagOwners.
2. Add `tag:pancakeslicer` to the assignable tags of the operator
   OAuth client.
3. Add a tailnet policy grant for `tag:pancakeslicer` on ports 80 and
   443. Copy the grant style of `tag:boiler`. See
   [`shelly-control.md`](shelly-control.md).
4. Check the tailnet policy for a grant that lets `tag:k8s` devices
   reach `troodon.hedgehog-wage.ts.net` on port 7125.

Expected result: the grant exists. The egress proxy for Moonraker
carries the default tag `tag:k8s`. If the grant is missing, add a
grant for `tag:k8s` to `troodon` on port 7125.

## Devices and signing

2 Tailscale proxy devices join at the first sync. Tailnet Lock blocks
each new device until a trusted key signs it.

The device `pancakeslicer` serves the web UI. The egress proxy for
Moonraker joins as `pancakeslicer-troodon-moonraker`. The operator
names an egress proxy after its namespace and its Service.

Sign the devices on the Hermes host:

1. List the locked-out devices:

   ```sh
   sudo tailscale lock status
   ```

2. Sign each device with its node key:

   ```sh
   sudo tailscale lock sign nodekey:<key>
   ```

If a proxy accepts connections and forwards nothing, restart the
operator pod:

```sh
kubectl --context yornik-sharkshere -n tailscale rollout restart deploy/operator
```

CAUTION: Do not delete proxy objects 1 at a time. The operator holds
stale state and re-provisions half-built proxies. If a rebuild is
needed, list the proxy objects in the namespace first. Then delete the
full set in 1 command.

## Bearer token

The token guards every change. The browser trades it once for a signed
cookie. There are no user accounts.

Read the token:

```sh
sops -d manifests/pancakeslicer/pancakeslicer-app.enc.yaml
```

Rotate the token:

1. Generate a value:

   ```sh
   openssl rand -base64 24
   ```

2. Write the value into the Secret with `sops`.
3. Open the pull request. Merge it.
4. Restart the pod:

   ```sh
   kubectl --context yornik-sharkshere -n pancakeslicer rollout restart deploy/pancakeslicer
   ```

NOTE: A Secret change does not reach a running pod. The restart is
part of the rotation, not an extra step.

## Printer connection

The slicer reaches Moonraker through the egress Service
`troodon-moonraker`, port 7125. The pods have no other route to a
printer. `ORCA_WEB_PRINTER_NETWORK` in the deployment lists that 1
Service.

```mermaid
flowchart LR
    U["Browser on the tailnet"] -->|"HTTPS, bearer token"| P
    subgraph cluster["Cluster yornik-sharkshere"]
        P["PancakeSlicer pod, port 6868"]
        P -->|"in-cluster"| E["Service troodon-moonraker, port 7125"]
    end
    E -->|"egress proxy, tag k8s"| M
    M["Moonraker on troodon, port 7125"] --> K["Klipper, unix socket"]
```

The diagram shows the only route the slicer has to the printer. The
pod holds no printer route outside the egress Service.

NOTE: A change of the connection kind deletes the stored key. Enter
the Moonraker key again after a kind change. In the API, the `key`
field carries the secret. The `auth` field does not write the key
file.

Moonraker on troodon does not trust the tailnet range. The printer
connection carries the Moonraker API key. Loopback is a trusted client
of Moonraker, so no login is needed.

Read the key on the printer:

```sh
ssh troodon 'curl -s http://127.0.0.1:7125/access/api_key'
```

Enter the key in the printer connection form of the app. Use this URL:

```text
http://troodon-moonraker.pancakeslicer.svc:7125
```

A key reset on the printer breaks the link. Read the new key. Update
the form.

Diagnosis, in order:

1. Open `http://troodon` on a tailnet device.
2. Check that Mainsail answers. If it answers, the printer and its
   tailnet link are up.
3. If Mainsail is up, restart the operator pod. See
   [Devices and signing](#devices-and-signing).
4. Test the connection in the app.
5. If Mainsail is down, the printer or its tailnet link is down. Fix
   nothing in the cluster.

## Printer profile

The profile values come from `~/printer_data/config/printer.cfg` on
troodon. The machine is a Formbot Troodon 2.0, 350 mm bed, corexy, on
a BTT Octopus board. The toolhead is an E3D Revo hotend on a
StealthBurner with Clockwork 2.

Machine limits, from the `[printer]` block:

- Build volume: 350 x 350 x 310 mm.
- Travel: 300 mm/s at most.
- Acceleration: 3300 mm/s² at most (max_accel).
- Z axis: 15 mm/s and 350 mm/s².
- Square corner velocity: 5 mm/s.

The input shaper sets the ceiling. SHAPER_CALIBRATE measured the
values on 2026-12-10 with an ADXL345 on the PIS board. X runs MZV at
47.2 Hz. Y runs EI at 42.8 Hz, the lower frequency. The measurement
recommends 3300 mm/s² at most. printer.cfg sets max_accel to 3300.
Keep outer perimeters at 2500 mm/s². Let the other moves use up to
the 3300 ceiling. If SHAPER_CALIBRATE runs again, update this
section with the new values. See `docs/Resonance_Compensation.md`
in the Klipper git.

Extruder, from the `[extruder]` block:

- Nozzle 0.4 mm. Filament 1.75 mm.
- Hotend ceiling 305 °C. Keep profile temperatures at 300 °C or less.
- Pressure advance 0.02 s. This lives in Klipper. Do not duplicate it
  in the slicer.
- Volumetric flow: 12 mm³/s for everyday profiles, 15 mm³/s at most.
  Basis: a manual load pushed about 24 mm³/s and the extruder motor
  skipped. The config also caps the extrusion cross section at
  5.64 mm².
- Retraction: 1.5 mm at 30 mm/s. The `[firmware_retraction]` block on
  the printer holds the same values. Direct drive tolerates short
  retracts.

Start and end G-code: the printer macros run the full start sequence.
The sequence covers KAMP adaptive mesh, nozzle brush wipe, gantry
leveling and purge. The machine G-code must call the macro and add
nothing else.

- Start: `PRINT_START EXTRUDER=<nozzle temp> BED=<bed temp>`
- End: `PRINT_END`

Do not add warmup, mesh, skirt or purge in the slicer. The macro
already does each. Verify the exact placeholder names in the machine
G-code editor of the app at first setup.

Other switches, from printer.cfg:

- `[gcode_arcs]` is enabled. Turn arc fitting on.
- `[exclude_object]` is enabled. Keep the object exclusion marks.
- Z moves stay under 15 mm/s. Keep z-hop off. The nozzle brush cleans
  the tip instead.

Non-planar: the app checks non-planar moves against a head model. The
catalog does not list StealthBurner with a Revo. Non-planar jobs run
against a conservative generic head. Print the 8-cone clearance model
before any steep non-planar work. Watch the preview before each
non-planar print.

## Engine and memory

The pod runs 2 engine jobs at most (`ORCA_WEB_MAX_JOBS`). More
requests wait in a queue. The memory limit is 6 GiB. A slice above the
limit dies with OOMKilled, exit 137, and the job reports failure.

1. Check the pod:

   ```sh
   kubectl --context yornik-sharkshere -n pancakeslicer get pods
   ```

2. If the pod restarts, read the log:

   ```sh
   kubectl --context yornik-sharkshere -n pancakeslicer logs deploy/pancakeslicer
   ```

3. If the cause is OOMKilled, reduce the model complexity. Re-slice.

## Restore

All server state sits on the PVC: projects, models, profiles, printer
settings and preferences. No offsite backup job exists yet. A lost PVC
loses the library. The profile values above rebuild the settings. The
printer keeps its own state.

NOTE: The image ships no shell and no tar. A copy through the pod is
not possible. Take snapshots on the TrueNAS side instead. The volume
is the TrueNAS dataset of the PVC.

## First-boot checklist

1. Watch the rollout:

   ```sh
   kubectl --context yornik-sharkshere -n pancakeslicer rollout status deploy/pancakeslicer
   ```

2. Sign both proxy devices. See
   [Devices and signing](#devices-and-signing).
3. Open https://pancakeslicer.hedgehog-wage.ts.net.
4. Enter the bearer token.
5. Read the Moonraker API key. See
   [Printer connection](#printer-connection).
6. Add the printer connection with the URL and the key.
7. Test the connection.
8. Set the printer profile values. See
   [Printer profile](#printer-profile).
9. Slice 1 small model. Expected result: the job finishes.
10. Send the G-code. Expected result: Mainsail on troodon lists the
    file.
