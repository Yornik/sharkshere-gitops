# PancakeSlicer

PancakeSlicer slices 3D models and sends the G-code to the Troodon 2.0
printer. The server runs in namespace `pancakeslicer`, one pod, on the
`pancakeslicer-data` PVC. The web UI is tailnet only:
https://pancakeslicer.hedgehog-wage.ts.net.

Upstream: github.com/ZimengXiong/PancakeSlicer (AGPL-3.0). The
slicing engine is the OrcaSlicer C++ core. The server starts one
engine process per slice and streams progress to the browser.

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

## Devices and signing

Two Tailscale proxy devices join at the first sync. Tailnet Lock
blocks each new device until a trusted key signs it. Run on the Hermes
host:

```console
sudo tailscale lock status
sudo tailscale lock sign nodekey:<pending key>
```

The device `pancakeslicer` serves the web UI. The egress proxy for
Moonraker carries the name of its Service, `troodon-moonraker`.

Before the merge, add the tag `tag:pancakeslicer` in two places of
the Tailscale admin console: tagOwners, and the assignable tags of
the operator OAuth client. The operator sets the tag only at device
creation. A later change costs a device replacement plus a new
signature. See docs/incidents/2026-10-23-truenas-smb-proxy-default-tag.md.

If a proxy accepts connections and forwards nothing, restart the
operator pod once:

```console
kubectl -n tailscale rollout restart deploy/operator
```

Do not delete proxy objects one at a time. The operator then holds
stale state and re-provisions half-built proxies. If a rebuild is
needed, list the proxy objects in the namespace, then delete the full
set in one command.

## Bearer token

Read the token:

```console
sops -d manifests/pancakeslicer/pancakeslicer-app.enc.yaml
```

The token guards every change. The browser trades it once for a
signed cookie. Rotate: generate a new value with
`openssl rand -base64 24`, write it with `sops`, merge, then restart
the pod. A Secret change does not reach a running pod:

```console
kubectl -n pancakeslicer rollout restart deploy/pancakeslicer
```

## Printer connection

The slicer reaches Moonraker through the egress Service
`troodon-moonraker`, port 7125. The pods have no other route to a
printer. `ORCA_WEB_PRINTER_NETWORK` in the deployment lists that one
Service.

Moonraker on troodon does not trust the tailnet range, so the printer
connection carries the Moonraker API key. Read it on the printer:

```console
ssh troodon 'curl -s http://127.0.0.1:7125/access/api_key'
```

Loopback is a trusted client of Moonraker, so no login is needed.
Enter the key in the printer connection form of the app. A key reset
on the printer breaks the link: read the new key and update the form.

Diagnosis, in order:

1. Open `http://troodon` on a tailnet device. Mainsail answers there?
   Then the printer and its tailnet link are up.
2. Mainsail up, send still fails: the break sits in the cluster path.
   Restart the operator pod, then test the connection in the app.
3. Mainsail down too: the printer or its tailnet link is down. Fix
   nothing in the cluster.

## Printer profile

The profile values come from `~/printer_data/config/printer.cfg` on
troodon. The machine is a Formbot Troodon 2.0, 350 mm bed, corexy,
on a BTT Octopus board. The toolhead is an E3D Revo hotend on a
StealthBurner with Clockwork 2.

Machine limits, from the `[printer]` block:

- Build volume: 350 x 350 x 310 mm.
- Travel: 300 mm/s at most.
- Acceleration: 7000 mm/s² at most.
- Z axis: 15 mm/s and 350 mm/s².
- Square corner velocity: 5 mm/s.

The input shaper sets the practical ceiling. X runs 2hump EI at
78.6 Hz. Y runs EI at 46.8 Hz, the lower frequency. Keep outer
perimeters at 4000 mm/s² and give the other moves up to the 7000
ceiling. Klipper selects max acceleration from a test print, not
from a formula (`docs/Resonance_Compensation.md` in the Klipper
git). The 7000 value on this machine is the tested limit.

Extruder, from the `[extruder]` block:

- Nozzle 0.4 mm, filament 1.75 mm.
- Hotend ceiling 305 °C. Keep profile temperatures at 300 °C or
  less.
- Pressure advance 0.02 s. This lives in Klipper. Do not duplicate
  it in the slicer.
- Volumetric flow: 12 mm³/s for everyday profiles, 15 mm³/s at most.
  Basis: a manual load pushed about 24 mm³/s and the extruder motor
  skipped. The config also caps extrusion cross section at 5.64 mm².
- Retraction: 1.5 mm at 30 mm/s, the same values as the
  `[firmware_retraction]` block on the printer. Direct drive
  tolerates short retracts.

Start and end G-code: the printer macros run the full start sequence
(KAMP adaptive mesh, nozzle brush wipe, gantry leveling, purge). The
machine G-code must call the macro and add nothing else:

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

Non-planar: the app checks non-planar moves against a head model.
The catalog does not list StealthBurner with a Revo. Non-planar jobs
run against a conservative generic head. Print the 8-cone clearance
model before any steep non-planar work. Watch the preview before
each non-planar print.

## Engine and memory

The pod runs 2 engine jobs at most (`ORCA_WEB_MAX_JOBS`). More
requests wait in a queue. The memory limit is 6 Gi. A slice above
the limit dies with OOMKilled, exit 137, and the job reports
failure. Reduce model complexity, then re-slice.

```console
kubectl -n pancakeslicer get pods
kubectl -n pancakeslicer logs deploy/pancakeslicer
```

## Restore

All server state sits on the PVC: projects, models, profiles,
printer settings and preferences. No offsite backup job exists yet.
A lost PVC loses the library. The profile values above rebuild the
settings. The printer keeps its own state.

The image ships no shell and no tar, so a copy through the pod is
not possible. Take snapshots on the TrueNAS side instead: the volume
is the TrueNAS dataset of the PVC, and a dataset snapshot covers the
library.

## First-boot checklist

1. Watch the rollout:
   `kubectl -n pancakeslicer rollout status deploy/pancakeslicer`.
2. Sign both proxy devices. See above.
3. Open https://pancakeslicer.hedgehog-wage.ts.net. Enter the bearer
   token.
4. Read the Moonraker API key. Add the printer connection with URL
   `http://troodon-moonraker.pancakeslicer.svc:7125`. Test it.
5. Set the printer profile values from the section above.
6. Slice one small model. The job must finish.
7. Send a test G-code. Mainsail on troodon must list the file.
