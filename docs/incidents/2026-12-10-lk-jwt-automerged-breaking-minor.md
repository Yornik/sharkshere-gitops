# 2026-12-10 lk-jwt-service automerged a breaking minor

**Component:** MatrixRTC token service, namespace `livekit`.
**Severity:** Element Call down for about 60 minutes. The homeserver stayed up.

## Effect

`deploy/lk-jwt-service` crash-looped from the ArgoCD sync at
2026-12-10T18:39:57Z. Element Call issued no tokens, so no call could
start or join. `KubePodCrashLooping` did not page: the crash ran about
60 minutes, at the gate.

## Cause

Renovate PR #813 bumped the image pin from 0.10.0 to 0.11.0. The
docker-minor automerge rule merged it at 06:37:46Z. Upstream
0.11.0 removed the standalone mode in a minor release. The binary
starts, logs 2 lines, and exits 1:

```text
WARN lk_jwt_service::config: LIVEKIT_FULL_ACCESS_HOMESERVERS is no longer supported and ignored
The app service token(s) (LIVEKIT_AS_TOKEN/LIVEKIT_HS_TOKEN or LIVEKIT_AS_REGISTRATION_FILE) and LIVEKIT_HS_SERVER_NAME must be set.
```

The deployment had no application-service tokens and no
LIVEKIT_HS_SERVER_NAME, so every start failed. The runbook had warned
since 2026-12-05, commit 1efcd8e: "Version 0.10.0 of lk-jwt-service is
the last standalone release. Read its README at the tag before you bump
it." The warning lived in prose only. No Renovate rule enforced it, and
no CI check reads a changelog.

The sync applied the merge 12 hours late, at 18:39:55Z, although the
Application auto-syncs. The reason for the lag is not recorded. The
cluster kept the working 0.10.0 pod for those 12 hours.

## Correction

PR #818 migrated the service to the 0.11.0 application-service mode.
The change adds a registration file in Tuwunel, the 2 tokens as env
values, and the /sfu_webhook route. PR #20 in sharkshere-ansible added the SFU webhook
setting. A real call on 2026-12-10 verified the chain end to end: 4
event types delivered with status 200. PR #819 drops the fallback poll.

## Prevention

A Renovate rule now holds every bump of
`ghcr.io/element-hq/lk-jwt-service` for a person. The prBodyNotes of
the rule name the check at the point of action. Upstream ships
breaking changes in minor bumps, so a bump of this image is a review
task.

The 12-hour lag exposed a blind spot: no check reports an Application
that stays OutOfSync on an auto-synced app for hours. Gap G20 records
it.

## Evidence

- `kubectl -n livekit logs deploy/lk-jwt-service --previous`: the 2
  lines quoted above, exit code 1, startedAt equal to finishedAt.
- `kubectl -n livekit get rs`: the 0.11.0 ReplicaSet was created at
  2026-12-10T18:39:57Z. The 0.10.0 ReplicaSet had run since
  2026-12-05.
- PR #813 on GitHub, merged at 2026-12-10T06:37:46Z by Renovate under
  the `automerge` label.
- The v0.11.0 release notes: "The service can no longer be run
  standalone."
- `kubectl -n argocd get application livekit`: the sync operation
  started at 2026-12-10T18:39:55Z. The merge is 12 hours older.
- `git show 1efcd8e:docs/runbooks/livekit.md`: the warning line existed
  before the bump merged.
