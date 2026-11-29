# Recyclarr 9 removed `sync --config`, so the CronJob could not sync

**Date:** 2026-11-29
**Component:** `recyclarr` CronJob in the namespace `jellyfin`
**Severity:** low. No sync ran for 1 day and 10 hours. No profile changed in that time. The first scheduled run would have failed on 2026-11-30.

## Effect

From 2026-11-28 10:59 UTC to 2026-11-29 21:33 UTC, no Recyclarr run could sync Sonarr or Radarr.

The first run on Recyclarr 9 was a manual run on 2026-11-29 at 21:25 UTC, after #751. It had to apply the new score of `x265 (no HDR/DV)`. The container exited at once, 3 times, and the Job failed with `BackoffLimitExceeded`. Its log:

```
[REMOVED] The `--config` option of `sync` was removed; move your configuration files into the `configs` directory.
```

The pods were deleted when the Job failed, so the log was read from a second run.

No scheduled run fell in the window. The CronJob runs on Monday at 04:17 Europe/Amsterdam, and the last success was on 2026-11-23 at 03:17 UTC. The run of 2026-11-30 would have failed the same way, and `KubeJobFailed` would have fired.

## Cause

Renovate opened #734, a major bump of `ghcr.io/recyclarr/recyclarr` from 8.8.1 to 9.0.0. It was merged by hand on 2026-11-28 at 10:59 UTC.

Recyclarr 9 changes how it runs:

1. The image runs a long-lived Recyclarr server. CLI commands go to that server.
2. The image sets `RECYCLARR_SERVER_URL=http://127.0.0.1:7982`, so `recyclarr sync` looks for a server in its own container.
3. `sync --config` is removed. Recyclarr reads every YAML file in `$RECYCLARR_CONFIG_DIR/configs`. The image sets `RECYCLARR_CONFIG_DIR=/config`.
4. Recyclarr no longer creates the `configs` directory.

The CronJob ran `recyclarr sync --config /etc/recyclarr/recyclarr.yml`, with the ConfigMap at `/etc/recyclarr`. Recyclarr 9 refuses the option before it reads any file.

The release notes in #734 said **BREAKING** 4 times. No check on the pull request runs the image. Lint, schema validation and the Helm render all passed.

## Correction

1. Run the new spec as a one-off Job with `recyclarr sync --preview` on 2026-11-29 at 21:32 UTC. Result: `sonarr-main` with `changes: Quality Profiles 1`, `radarr-main` with `changes: none`.
2. Run it again with `recyclarr sync` at 21:33 UTC. Sonarr then scored `x265 (no HDR/DV)` at 0 in `Remux 2160p (Alternative)`.
3. Change `manifests/recyclarr/cronjob.yaml`:
   - The command is `recyclarr sync`, without `--config`.
   - `RECYCLARR_SERVER_URL` is empty. `recyclarr sync` then starts a private server for the length of the command, with a one-time key, and stops it at the end. The source of v9.0.0 does this in `ServerConnectionFactory.cs`. No API key Secret for the server is needed.
   - The ConfigMap mounts at `/config/configs`, over the `configs` directory of the state volume.
4. Delete the 2 failed manual Jobs, so that `KubeJobFailed` does not fire for them.

The keys of `recyclarr.yml` are valid in v9. The 2 runs in steps 1 and 2 read the same file, with `!env_var` for the API keys.

## Prevention

- A major bump of an image with a changed command line passes every check of this repository. Before a major bump of Recyclarr, read the upgrade guide that its release notes link, then run the Job by hand once after the sync.
- `KubeJobFailed` catches a failed scheduled run, but only on the next Monday. A run by hand after a merge finds the fault the same day. See `docs/runbooks/seerr-sonarr.md`, "How to run it now".
- The image now expects a long-lived server. Recyclarr also ships an official Helm chart for that. The CronJob keeps 1 short run each week and no Service.

## Evidence

- The log of the second manual Job on 2026-11-29 at 21:31 UTC, quoted under Effect.
- The status of the first manual Job: `BackoffLimitExceeded`, 3 container starts in 26 seconds.
- `kubectl -n jellyfin get cronjob recyclarr`: last schedule and last success 2026-11-23 03:17 UTC.
- #734: labels `renovate` and `major`, merged on 2026-11-28 at 10:59 UTC. The changelog of v9.0.0 in its body.
- The Recyclarr source at tag `v9.0.0`: `Dockerfile`, `docker/entrypoint.sh`, `src/Recyclarr.Cli/Console/RemovedCommands.cs`, `src/Recyclarr.Cli/Server/ServerConnectionFactory.cs` and `src/Recyclarr.Core/Platform/AppPaths.cs`.
- The logs of the preview Job and the sync Job: `Instance radarr-main finished with status Succeeded; changes: none` and `Instance sonarr-main finished with status Succeeded; changes: Quality Profiles 1`.
- The Sonarr API after the sync: `x265 (no HDR/DV)` with score 0 in `Remux 2160p (Alternative)`.
