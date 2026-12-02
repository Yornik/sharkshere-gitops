# The fail2ban plugin failed to load, so Traefik dropped its routes and answered 404

**Date:** 2026-12-02
**Component:** Traefik v3.7.4, fail2ban plugin, `apps/values.yaml` plugin pin, 11 IngressRoutes across 10 Applications
**Severity:** 8 public hosts answered 404 for about 45 hours. Bitwarden clients could not sync, and Matrix federation was down. No alert fired.

## Effect

Renovate PR #745 grouped all patch updates. It moved the fail2ban pin from v0.9.0 to v0.9.1. The merge landed at 14:08:29 UTC on 2026-11-30. ArgoCD applied the new pin within one minute, and the Traefik ReplicaSet of 14:09:33 UTC took it.

The plugin did not load. Traefik then dropped every router that references a fail2ban middleware. These public hosts answered Traefik's bare 404 until 2026-12-02 11:13 UTC:

- passwords.yornik.eu — Bitwarden clients could not sync
- todo.yornik.eu
- pub.fedishark.eu — the ActivityPub federation of GoToSocial was down
- finfra.party — Matrix federation and webhooks were down
- cavecafe.party
- jelly.yornik.eu
- go-learn.party and vesper-labs.org
- bokings-driessen.party
- secure-share.yornik.eu on `/api/v1` only; its second route has no fail2ban and kept working

PrivateBin, GitLab, omni-tools and www.yornik.eu kept working. Their routes use no fail2ban middleware. Tailnet traffic does not pass through Traefik, so the tailnet-only services, ASF, ArgoCD and Grafana, were not affected.

The user found the outage from a Bitwarden sync failure at about 10:50 UTC on 2026-12-02. No check was red. The health cron checks pods, ArgoCD, PVCs and CNPG, not public routes. Prometheus and Alertmanager kept working, and a missing router raises no metric. The cron's own Alertmanager feed depends on in-cluster paths, so it saw nothing.

## Cause

Upstream released v0.9.1 at 09:33 UTC on 2026-11-30. Its fix for multi-value response headers uses `maps.Copy`. The Yaegi interpreter inside Traefik cannot compile that call. Each pod start logged the failure once and then disabled the plugin:

```text
{"level":"error","plugins":["fail2ban"],"error":"failed to create Yaegi
interpreter: failed to import plugin code \"github.com/tomMoulard/fail2ban\":
1:21: import \"github.com/tomMoulard/fail2ban\" error: ... import
\"github.com/tomMoulard/fail2ban/pkg/response/status\" error: 55:37: undefined
type for K","message":"Plugins are disabled because an error has occurred."}
```

Upstream fixed the plugin 6 hours later. v0.9.2, released at 15:58 UTC the same day, carries the note "copy headers without maps.Copy so Yaegi loads the plugin (#329)". No new Renovate PR followed. The grouped PR was merged, so the broken pin sat in `main`, and the next fail2ban PR was #764 to v0.11.0.

Two properties made the outage silent. First, a missing router produces no metric, no ArgoCD drift, and no failed probe; every Application stayed `Synced` and `Healthy`, because their pods ran fine. Second, Traefik logs the plugin failure only at startup, and the access log is JSON. About 50 MB of access log per day rotate past the 10 MB kube cap, so the startup lines were gone within hours. A search over the last 48 hours of logs returned no error line.

## Correction

A manual rollout restart at 11:08 UTC on 2026-12-02 re-downloaded the same v0.9.1 pin and logged the same error. This proved the failure repeats at every pod start. A fresh startup log was read within 30 seconds of the roll, before rotation could hide it.

The user merged PR #764 at 11:06:41 UTC. It moves the pin to v0.11.0, which contains the Yaegi-safe header code. ArgoCD applied it, and the ReplicaSet of 11:13:16 UTC took it. The startup log said "Plugins loaded." at 11:13:32 UTC. Curls confirmed 200 for every listed host at 11:16 UTC.

## Prevention

1. Give the plugin pin a release delay. A `minimumReleaseAge` of 2 days on the fail2ban package rule in `renovate.json5` would have kept v0.9.1 out of the grouped PR, because v0.9.2 was out within 6 hours. v0.11.0 was out within a day and passed this cluster.
2. Add a public canary to the health cron, [`scripts/cluster-health.py`](../../scripts/cluster-health.py). One `GET` of `https://passwords.yornik.eu/alive` with an expected 200 enters the existing 60-minute gate. This outage would have raised one alert after the hour, instead of none after 45 hours. Gaps G18 and G19 in [`docs/tech/monitoring.md`](../tech/monitoring.md) record the wider gap.
3. Treat "Plugins are disabled because an error has occurred." in a fresh Traefik startup log as a page-worthy event. The log line is the only output the failure gives, and only a fresh log still holds it.

## Evidence

- `gh pr view 745 --json mergedAt`: 2026-11-30, and its diff carries the v0.9.1 pin.
- ReplicaSet `traefik-5d658bcf4`, revision 49, created 2026-11-30T14:09:33Z, one minute after the merge. Its pod later moved node in the Talos upgrade of that evening; the error repeated.
- The startup error above, captured from the pod of 11:08 UTC on 2026-12-02 before rotation. A search over the previous 48 hours returned no error line.
- Traefik dropped these routers at startup, per the same log: `argocd`, `jellyfin`, `matrix`, `soiree`, `vikunja`, `gotosocial`, `foundry`, `secure-file-share`, `go-practice`, `vaultwarden`.
- ReplicaSet `traefik-57cf9785f8`, revision 51, created 2026-12-02T11:13:16Z. Startup log: "Plugins loaded." at 11:13:32Z.
- `curl https://passwords.yornik.eu/` and the other hosts returned 404 at 11:03 UTC and 200 at 11:16 UTC. `secure-share.yornik.eu/api/v1` matched its router again.
- The ACME renewal error for `asf.fedishark.eu` in the same log is not part of this incident. That host is tailnet-only now, its public DNS records are gone, and the renewal of its orphaned certificate fails by design.
