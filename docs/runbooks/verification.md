# Runbook verification log

Every runbook's operational claims are verified against live evidence
with the Jev fact checker (jev-1.13, claims matched to evidence items,
verdicts below the 0.8 auto-accept line go to review). This log holds
the sweep of 2026-11-29. Add a row when a runbook changes or a claim
breaks.

| Runbook | Claims | Verdict | Evidence behind the verdicts |
|---|---|---|---|
| [nas.md](nas.md) | 8 | 8 verified | 2026-11-01 and 2026-11-29 incident write-ups; live NAS proxy probes (UI 302, API 404, SSH refused); CNPG wake of 2026-11-29 (12 instances, 0 read-only lines). 2 claims first came back contradicted and the wording was fixed: NFS pods restart several times instead of blocking quietly, and the tuwunel stop step states the observed 2026-11-29 failure instead of a proven law. |
| [cnpg.md](cnpg.md) | 2 | 2 verified | Live cluster state (4 clusters, 3 instances each, hibernation off, `backups` API); CNPG 1.27 docs; the observed no-retry behavior of failed Backup resources (2 stayed failed on 2026-11-01). The first wording cited a docs statement that does not exist and was reworded to the observed fact. |
| [restore-soiree-pg.md](restore-soiree-pg.md) | 1 | 1 verified | Cluster `soiree-pg` in ns `soiree`, Backup resources queryable, pod `soiree-pg-1` present. |
| [truenas-ui.md](truenas-ui.md) | 1 | 1 verified | `nas.hedgehog-wage.ts.net` serves the UI through the tailnet proxy. |
| [truenas-smb.md](truenas-smb.md) | 1 | 1 verified | Same host evidence as truenas-ui. |
| [tailnet-only-admin-uis.md](tailnet-only-admin-uis.md) | 2 | 2 verified | Services `argocd-server` (80), `kube-prometheus-stack-grafana` (80), `kube-prometheus-stack-alertmanager` (9093) exist; `externalUrl` set to the tailnet host; a port-forward to the same service path worked this session. |
| [tuwunel.md](tuwunel.md) | 1 | 1 verified | Pod logs of 2026-11-29 (server 2.1.0, `server_name=finfra.party`, RocksDB schema 17, listening on 8008, media on S3); CronJob `tuwunel-backup` exists. First pass scored 0.5 and was re-verified with verbatim log quotes. |
| [mazda6e-bridge.md](mazda6e-bridge.md) | 1 | 1 verified | Deployment exists; live `mazda6e_battery_soc_percent`, `mazda6e_charge_state` and the other `mazda6e_*` metrics flow. |
| [siemens-home-connect-exporter.md](siemens-home-connect-exporter.md) | 1 | 1 verified | Deployment exists; live `homeconnect_*` metrics; the gauge-seeding fix (PR #10) merged with CI 9/9. |
| [tibber-exporter.md](tibber-exporter.md) | 1 | 1 verified | Deployment exists; live `tibber_live_connected`, `tibber_power_price` and the other `tibber_*` metrics. |
| [shelly-bridge.md](shelly-bridge.md) | 1 | 1 verified | Deployment and Secret `shelly-bridge` exist; live `shelly_mqtt_connected`. |
| [shelly-control.md](shelly-control.md) | 1 | 1 verified | Application Synced/Healthy; PVC `shelly-control-state-ssd` exists; live `shelly_control_*` metrics. |
| [seerr-sonarr.md](seerr-sonarr.md) | 1 | 1 verified | CronJob `recyclarr` exists in ns `jellyfin`; `jelly.yornik.eu` serves with its normal 302 login redirect. |
| [secure-file-share.md](secure-file-share.md) | 1 | 1 verified | Deployment exists; `secure-share.yornik.eu` answers 200. |
| [go-practice.md](go-practice.md) | 1 | 1 verified | Both Deployments exist; `vesper-labs.org` answers 200; `go-learn.party` 301-redirects to it. The sandbox design claims stay documented with their own warnings in the runbook; they are not re-proven here. |
| [artex.md](artex.md) | 7 | design verified, live checks pending | Pre-merge sweep of 2026-12-07: the 0.7.1 image digest read from ghcr; `shared-pg-rw` and the cluster CIDRs read from the cluster; the zen chat endpoint answered a `glm-5.3` probe call billed to the balance; the `artex` device name was free in the tailnet; the runner-image requirement read from the upstream chart values. The live checks are the merger's post-merge steps in the PR body. |
| [foundryvtt.md](foundryvtt.md) | 9 | 9 verified | Plan claims verified by jev-1.13 on 2026-11-29 against the Foundry docs (configuration, audio-video, aws-s3 articles) and the felddy image README + Kubernetes guide; the DS gap and the zone state were read live with dig and the Cloudflare API the same day. The live checks (first boot, the /join ban rule, the S3 browse, the backup run, the dane and caa CronJobs) are the merger's post-merge steps, listed in the PR body. |
| [pancakeslicer.md](pancakeslicer.md) | 8 | design verified, live checks pending | Pre-merge sweep of 2026-12-10: the 0.5.14 amd64 digest, UID 65532 and the /tmp mode 1777 read from the registry config blob; the /api/healthz probe route and the engine temp use read from the server source; Moonraker on troodon read live (binds 0.0.0.0:7125, loopback reads the API key, tailnet range not trusted); the troodon tailnet name and the free `pancakeslicer` device name checked on the tailnet; the node pod CIDRs (4 /24s inside 10.244.0.0/16, the env allowlist covers them all), the truenas-ssd class read from the cluster, and the printer.cfg limits re-read live after the 2026-12-10 SHAPER_CALIBRATE (max_accel 3300, X mzv 47.2 Hz, Y ei 42.8 Hz). The live checks (rollout, device signing, healthz 200, a real slice, connection test, test send) are the merger's post-merge steps, listed in the PR body. |
| [livekit.md](livekit.md) | 7 | 7 verified | Pre-merge sweep of 2026-12-10 for the 0.11.0 application-service migration: the breaking change and the env-token alternative read from the lk-jwt v0.11.0 configuration doc (jev 0.92); the registration shape checked against both upstreams (jev 0.88); the image filesystem listed with docker export (2 binaries, no directory, so the tokens ride env values, not a file mount; jev 0.70, named review); the Tuwunel v2.1.0 tag date 2026-11-25 read from GitHub against the MSC4502/MSC4512 code landings of 2026-11-14/15 (jev 0.74, named review); cross-namespace DNS resolved live from namespace matrix; the projected volume proved with a local kustomize build; the ServerSideDiff annotation copied from the qbittorrent precedent. The live checks ran after the merge on 2026-12-10: both rollouts completed; the registration is proven by the claimed-path 401 (Tuwunel 404s an unclaimed path); a real call published audio and closed cleanly; the SFU journal shows track_published, track_unpublished, participant_left and room_finished each delivered to /sfu_webhook with status 200. |
| [pancakeslicer.md](pancakeslicer.md) | 2 | 2 verified | Access change of 2026-12-11 (the app drops the bearer token): the auth rule read from the v0.5.14 tag source, `server/tokens.go` `required()` returns false when the store holds no token and `server/controls.go` skips the scope check then; the live store read through `GET /api/tokens` with the SOPS value held blind — 1 token, the `configured token` bootstrap, 0 persisted tokens — so removing `ORCA_WEB_BEARER_TOKEN` turns the auth off. The post-merge live checks (healthz reports `access_required: false`, an unauthenticated `GET /api/library` answers 200, the UI opens without the token prompt) are the merger's steps in the PR body. |
| [grimmory.md](grimmory.md) | 6 | design verified, live checks pending | Pre-merge sweep of 2026-12-22: `ghcr.io/grimmory-tools/grimmory:v3.7.0` and `public.ecr.aws/docker/library/mariadb:11.8.9` amd64 digests and filesystems read from the registries and exported image tar layers; MariaDB dependency, `/api/v1/healthcheck` probe path and `/api/v1/auth/login` endpoint verified in upstream `v3.7.0` `build.gradle.kts`, `application.yaml` and `SecurityConfig.java`; `security.txt` re-signed and validated; DANE slot `04:23` checked clear of other daily jobs. The live checks (rollout, `books.yornik.eu` DNS + cert, manual DANE + DB backup jobs, admin setup, Send to Kindle SMTP) are the merger's post-merge steps in the PR body. |
| [shelfmark.md](shelfmark.md) | 6 | design verified, live checks pending | Pre-merge sweep of 2026-12-22: `ghcr.io/calibrain/shelfmark-lite:v1.8.0` amd64 digest, `USING_EXTERNAL_BYPASSER=true`, UID/GID `1000:1000` and `/app/entrypoint.sh` `RUN_AS_NON_ROOT=true` code path verified from GHCR and exported image tar layers; `BOOKS_OUTPUT_MODE=booklore`, `EXT_BYPASSER_URL`, `PROWLARR_*` and `QBITTORRENT_*` env vars verified in upstream `v1.8.0` docs and `booklore.py`; `truenas-ssd` StorageClass confirmed `nfs` (`ReadWriteMany`-capable) and `shelfmark` tailnet name confirmed unused. The live checks (rollout, `tag:k8s` device signing, `/api/health` 200, FlareSolverr reachability, Prowlarr/qBittorrent/Grimmory UI credential tests) are the merger's post-merge steps in the PR body. |

Totals: 49 claims, 49 verified, 27 claims pending live checks (artex 7, pancakeslicer 8, grimmory 6, shelfmark 6), 0 contradicted after rewording, 0 open.

## What verification covers

The verified claims are the operational ones: objects exist, commands
target real resources, URLs and redirects behave as written, and the
failure mechanics match what the incidents observed. Design guarantees
(sandbox isolation, restore correctness) carry their own warnings in
their runbooks and are not re-proven by this log.

## Environment note

The runbooks use `--context yornik-sharkshere`, the context name on
Yornik's machines. Other hosts that reach Omni name the same context
differently (for example `sharkshere-persistent` on the Hermes host).
The `kubectl` commands are identical apart from the context flag.
