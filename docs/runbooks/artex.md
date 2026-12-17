# ARTEX

ARTEX is the autonomous penetration testing platform of BaaRai/ARTEX
(AGPL-3.0). A planner breaks a goal into intents, workers run real
tools, and every finding stays bound to the traffic that proves it. The
panel is 1 Go binary with the Next.js UI embedded. PostgreSQL is the
only external dependency. This runbook covers the cluster deployment.

The panel runs version 0.7.1, pinned by digest. See the deployment
manifest for the pin and for the reason the per-task sandbox is off.

## Address

| Service | Address |
|---|---|
| Console | `https://artex.hedgehog-wage.ts.net` |

The console is reachable from a tailnet device only. There is no public
route and no public DNS record. Nothing answers the public internet.

Use the full name. See
[`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) for the proxy
model, the certificate behavior and the login gates of every service.

## Decision table

| Symptom | Scenario | Section |
|---|---|---|
| The console is unreachable | The new proxy device is not signed | [Activate the tailnet proxy](#activate-the-tailnet-proxy) |
| The console is unreachable | The panel pod is not running | [Panel health](#panel-health) |
| The first visit asks for a token | First run | [First run](#first-run) |
| A task makes no progress; tool calls fail | The LLM relay fails | [LLM backend](#llm-backend) |
| The logs name Postgres | shared-pg is down | [Database](#database) |
| The panel restarts; the log names the isolation self-test | Volume permissions | [Volumes](#volumes) |
| The alert `NodeHighNumberConntrackEntriesUsed` fires | A full-range scan fills the conntrack table of the panel node | [Authorized use](#authorized-use) |
| Renovate proposes a new image digest | Routine upgrade | [Upgrades](#upgrades) |
| Upstream publishes runner images with the kubernetes backend | Chart migration | [Chart migration](#chart-migration) |

## Activate the tailnet proxy

The Tailscale operator runs 1 proxy device for the Ingress
`artex-tailnet`. Tailnet Lock blocks a new device until a trusted key
signs it. The console is unreachable until then. Follow
[`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md), section "How
to activate a new proxy device". The device name is `artex`.

The Ingress sets the tag `tag:artex`, not the default `tag:k8s`. The 2
internet-facing jump hosts can reach `tag:k8s` proxies. Before the
merge, in the Tailscale admin console:

1. Add `tag:artex` to `tagOwners` in the tailnet policy.
2. Add `tag:artex` to the tags of the operator OAuth client. The
   client can assign those tags to a new device.

The operator sets the tag when it creates the device. A tag change after
the merge costs a device replacement and a new signature. See
[`../incidents/2026-10-23-truenas-smb-proxy-default-tag.md`](../incidents/2026-10-23-truenas-smb-proxy-default-tag.md).

Expected result:

```sh
tailscale status | grep artex
```

The line shows `artex` without a suffix. A name such as `artex-1` means
the old device held the name. Remove the old device in the admin
console and rename the new one.

## Panel health

1 replica, strategy `Recreate`. The data volume allows 1 writer.

```sh
kubectl --context yornik-sharkshere -n artex get pods
curl -sSI https://artex.hedgehog-wage.ts.net/ | head -1
```

The first command shows the pod `Running`, restarts `0`. The second
returns `200`, or a redirect to the login page.

The panel logs a loud degraded-mode warning at startup. The banner says
the task sandbox is off. That line is expected. It is not an incident.

```sh
kubectl --context yornik-sharkshere -n artex logs deploy/artex
```

The readiness endpoint is `/api/ready`. The health endpoint
`/api/health` answers without a session.

## First run

The first visit to the console shows `/setup`. It asks for the one-time
setup token that the panel prints at startup.

```sh
kubectl --context yornik-sharkshere -n artex logs deploy/artex | grep "Setup token"
```

Paste the token, then set the console password. The token protects the
first claim only. The console password and the tailnet gate protect
everything after.

## LLM backend

The OpenCode account exposes 2 OpenAI-compatible endpoints:

| Base URL | Bills | glm-5.3 monthly limit |
|---|---|---|
| `https://opencode.ai/zen/v1` | The prepaid credit balance | Per-token, until the balance is empty |
| `https://opencode.ai/inference/go/openai/v1` | The Go Plus plan allowance | $400/month, 20% per 5 hours, 50% per week |

The zen endpoint drained on 2026-12-07: 3 tasks billed 58.7 million
tokens on `glm-5.3` (about $25 at list price), and later calls answered
`402 Insufficient account funds`. The prepaid balance has no recovery
timer; only a top-up restores it.

The panel now calls the Go route. The real wiring lives in the database
profiles (`llm_profiles`), not in the environment:

1. `OpenCode Go — GLM-5.3`: the head. `is_default`, priority 100.
2. `OpenCode Go — GLM-5.3-Flash`: the failover tail. Priority 50.
3. The setting `llm_pool_enabled` is `true`, so the failover pool
   switches to flash when the head is unavailable.

Both profiles carry `session_header_key` `x-opencode-session`. Go
rejects a chat call without that header: `400 MissingSessionID`. The
panel then sends its per-conversation session id. The environment
cannot send the header, so the env values in the deployment are only a
bootstrap for a database without profiles — restore the profiles first
(the CNPG backups cover `llm_profiles`), then restart the panel. The
startup log shows the result:

```text
[engine] built provider for LLM profile 1 (openai / glm-5.3)
[engine] built provider for LLM profile 2 (openai / glm-5.3-flash)
[llmpool] LLM pooling enabled count=2 chain="..."
[engine] LLM configured from DB: openai / glm-5.3
```

The key is `OPENAI_API_KEY` in the encrypted Secret `artex-app`. The
same key works on both endpoints and also runs the Hermes agent. On the
Go route, a task spends from the Go Plus allowance, not the balance. A
5-hour window holds $80 of glm-5.3 usage; the 58.7-million-token night
of 2026-12-07 would have drawn $25 of it.

The deployment caps a task at 15,000,000 tokens through
`ARTEX_TASK_BUDGET_TOKENS`, planner and workers together. Task 1
measured 1.2 million tokens for 1 worker wave on 3 hosts. The cap
allows a full multi-wave pass. Set `0` in the deployment to remove the
cap, or set a per-task budget in the UI.

The panel also keeps LLM profiles in the UI, under System, then LLM.
The profiles of the UI extend the profile of the environment; they do
not replace it. Set the worker count under System, then Settings.

## Database

The panel owns 1 database, `artex`, on the shared-pg cluster. The
connection uses `sslmode=disable`, the house pattern for in-cluster
clients. See [`../tech/database.md`](../tech/database.md).

```sh
kubectl --context yornik-sharkshere -n shared-pg get database artex
```

Expected result: `APPLIED` `true`. The panel runs its database migrations
at startup, before the API answers. A migration failure keeps the pod
restarting; read the logs, then the CNPG runbook for the cluster state.

CNPG failures and their alerts: see [`cnpg.md`](cnpg.md).

## Secrets and rotation

1 encrypted Secret holds the app values, 1 holds the database role.

```sh
sops -d manifests/artex/artex-app.enc.yaml
sops -d manifests/shared-pg/role-artex.enc.yaml
```

`artex-app` holds 3 keys:

| Key | Meaning |
|---|---|
| `POSTGRES_PASSWORD` | The password of the `artex` role on shared-pg. The same value is in `role-artex.enc.yaml`. Rotate the 2 together. |
| `OPENAI_API_KEY` | The OpenCode key. The same key works on the zen endpoint (prepaid balance) and on the Go route (plan allowance), and runs the Hermes agent. Rotate it in the OpenCode console first, then edit this file. |
| `ARTEX_SECRET_KEY` | The key for the secrets ARTEX stores encrypted in its database. Losing it loses the stored secrets. The encrypted copy in this repository is the recovery copy. |

A rotation is complete only after a rollout restart. An env value from
`secretKeyRef` does not reload into a running pod:

```sh
kubectl --context yornik-sharkshere -n artex rollout restart deploy/artex
```

The role secret carries `cnpg.io/reload: "true"`. CNPG reloads the
password without a restart of the cluster.

## Volumes

2 claims, both on `truenas-ssd-iscsi`:

| Claim | Size | Holds |
|---|---|---|
| `artex-data` | 20 Gi | Task workspaces, traffic recordings, reports, wordlists |
| `artex-keys` | 1 Gi | `jwt.key` |

Block storage on `truenas-ssd-iscsi`: the init container chowns both
roots as root, and ext4 guarantees the chown succeeds. The class allows
volume expansion.

The database is on shared-pg and follows the CNPG backups. The data
volume has no offsite backup. A backup CronJob to Hetzner Object
Storage is a candidate follow-up, the pattern of
`docs/runbooks/` backup jobs.

## Upgrades

Renovate proposes a new tag and digest for the pinned image. The rule
for `ghcr.io/baarai/artex` in `renovate.json5` waits for a person: read
the release notes, then merge. ArgoCD syncs it, and the `Recreate`
strategy redeploys the panel. Read the startup log after every upgrade.
Check for the isolation self-test and for the migration messages.

The panel refuses to start when encrypted data exists and the secret key
does not work. After a refused start, check `ARTEX_SECRET_KEY` before
anything else.

## Chart migration

The per-task sandbox is off. Agent tools run in the panel pod as uid
10001. The panel-side gates stay on: tool approvals, argv deny and ask
rules, the target gate and the budgets. The panel-side gates see every
command. What is lost: the disposable worker pod per task and the
per-task egress proxy that filters the network.

Upstream ships a helm chart with a kubernetes sandbox backend. The
runner image of 0.7.1 does not contain that backend, and no later image
is published. Migrate when all 3 hold:

1. A release tag exists whose runner image supports the kubernetes
   backend. Check the tags of `ghcr.io/baarai/artex-runner`.
2. The cluster CNI enforces NetworkPolicy. The chart builds its egress
   promises on it. Cilium has enforced the policies since 2026-12-16.
3. The PVCs move with the chart: set `persistence.data.existingClaim`
   and `persistence.keys.existingClaim`. The workspaces under
   `tasks/` move to the new sandbox claim first.

Keep the tailnet Ingress. The chart runs its own ingress block only
when `ingress.enabled` is true.

## Authorized use

ARTEX is an offensive-security tool. Run it only against systems you
own, or systems whose owner authorized the test. The tailnet is the only
exposure.

The egress rule of the panel opens the internet. It closes the private,
link-local, cluster and tailnet ranges. The CNI does not enforce the
rule yet. To test a private range, remove the range from the egress rule
of `manifests/artex/networkpolicy.yaml` first. Treat the panel as a host
on the internet.

A full-range port scan fills the conntrack table of the node that runs
the panel. Task 1 reached 90.4 percent of 262,144 entries, and the alert
`NodeHighNumberConntrackEntriesUsed` fired. The entries drain within
minutes after the scan ends. The limit is a kernel default on the
nodes, not a setting of this repository. Raising it is an Omni cluster
config patch on `machine.sysctls`, the same mechanism as the
`podPidsLimit` patch that the tech README records.
