# sharkwedding: wedding planner and public invitation runbook

This runbook covers the `sharkwedding` application stack. It runs 2 workloads in namespace `sharkwedding`: Soiree at `https://plan.sharkwedding.men` for organisers and `soiree-public-invite` at `https://sharkwedding.men` for guests. Both share one database (`sharkwedding`) on the `soiree-pg` CloudNativePG cluster.

## Documents

| Document | Read it when |
|---|---|
| [`../tech/README.md`](../tech/README.md) | You need the traffic path, DNS layout or application inventory. |
| [`../tech/database.md`](../tech/database.md) | You work on `soiree-pg`, roles or backups. |
| [`../styleguide.md`](../styleguide.md) | You edit this runbook or another document. |
| [`verification.md`](verification.md) | You record post-merge verification results. |

## Architecture

| Component | Hostname or endpoint | Role |
|---|---|---|
| `soiree` (`:8080`) | `https://plan.sharkwedding.men` | Private planner UI and API for organisers (budget, tasks, vendors, guests, invitation editor). |
| `soiree` (`:8081`) | `http://soiree.sharkwedding.svc.cluster.local:8081` | ClusterIP-only internal API for `soiree-public-invite`, protected by a constant-time bearer token. |
| `soiree-public-invite` (`:8080`) | `https://sharkwedding.men` | Stateless Rust frontend for trilingual (`en`, `nl`, `id`) invitations, `.ics` calendar export, and email-OTP RSVPs. |
| `soiree-pg` (`sharkwedding`) | `soiree-pg-rw.soiree.svc.cluster.local:5432` | Dedicated PostgreSQL database owned by managed role `sharkwedding`. |
| Resend | `smtp.resend.com:465`, `https://api.resend.com/emails` | Transactional mail for planner resets (`plan.sharkwedding.men`) and guest OTP codes (`sharkwedding.men`). |

- Cilium enforces default-deny `NetworkPolicy` rules in namespace `sharkwedding`.
- `soiree-public-invite` can reach only `soiree:8081`, cluster DNS on port 53, and public HTTPS on port 443.
- `soiree-public-invite` cannot reach `soiree-pg`, `soiree:8080`, RFC1918 networks, or the tailnet.
- Both workloads run as non-root UID 65532 with read-only root filesystems and zero Linux capabilities.
- Both workloads expose Prometheus metrics on port 9090, scraped by `ServiceMonitor` resources in namespace `sharkwedding`.

## Prerequisites before merging

NOTE: This stack relies on 2 upstream image releases that publish after their feature pull requests merge.

1. Confirm `ghcr.io/yornik/soiree-public-invite:v0.1.1` exists in GHCR.
2. Confirm `ghcr.io/yornik/soiree:v1.7.0` exists in GHCR.
3. Review the encrypted values in `manifests/sharkwedding/sharkwedding-app.enc.yaml` with SOPS.

```sh
sops manifests/sharkwedding/sharkwedding-app.enc.yaml
```

4. Check that `SMTP_PASSWORD` and `RESEND_API_KEY` hold a Resend API key authorized for `sharkwedding.men` and `plan.sharkwedding.men`.
5. In the Cloudflare dashboard for `sharkwedding.men`, disable Universal SSL under SSL/TLS -> Edge Certificates.
6. In the Cloudflare dashboard for `sharkwedding.men`, enable DNSSEC and publish the DS record at the registrar.

## First-boot verification

1. Wait for ArgoCD to sync `soiree`, `external-dns`, `traefik-config`, and `sharkwedding`.
2. Check that both deployments are ready.

```sh
kubectl --context yornik-sharkshere -n sharkwedding rollout status deploy/soiree
kubectl --context yornik-sharkshere -n sharkwedding rollout status deploy/soiree-public-invite
```

3. Check that DNS resolves for both hostnames.

```sh
dig +short A sharkwedding.men
dig +short A plan.sharkwedding.men
```

4. Check TLS and health endpoints on both hostnames.

```sh
curl -fsSI https://plan.sharkwedding.men/healthz
curl -fsSI https://sharkwedding.men/healthz
```

5. If Traefik cached a failed ACME attempt before DNS propagated, restart Traefik.

```sh
kubectl --context yornik-sharkshere -n traefik rollout restart deploy/traefik
```

6. Check `/.well-known/security.txt` on both hostnames.

```sh
curl -fsS https://sharkwedding.men/.well-known/security.txt | head -n 6
curl -fsS https://plan.sharkwedding.men/.well-known/security.txt | head -n 6
```

7. Verify live DNSSEC validation for `sharkwedding.men` before you rely on DANE TLSA records.

```sh
dig +short DS sharkwedding.men @1.1.1.1
dig +dnssec +noall +comments sharkwedding.men SOA @1.1.1.1
```

Confirm that `DS` returns key tag `2371` and the `SOA` flags include `ad`. See [the 2026-12-27 incident](../incidents/2026-12-27-sharkwedding-dnssec-missing.md).

8. Trigger the CAA and DANE CronJobs once after TLS is live.

```sh
kubectl --context yornik-sharkshere -n external-dns create job --from=cronjob/caa-updater-sharkwedding caa-sharkwedding-init
kubectl --context yornik-sharkshere -n external-dns create job --from=cronjob/dane-updater-sharkwedding dane-sharkwedding-init
kubectl --context yornik-sharkshere -n external-dns create job --from=cronjob/dane-updater-plan-sharkwedding dane-plan-sharkwedding-init
```

9. Sign in at `https://plan.sharkwedding.men` with `BOOTSTRAP_ADMIN` and `BOOTSTRAP_PASSWORD` from `sharkwedding-app.enc.yaml`.
10. Change the organiser password and register a passkey in account settings.
11. Open the Guests tab, save the public invitation settings, add a test household, and verify an email-OTP RSVP at `https://sharkwedding.men`.

## Rotate the internal API token

Both workloads read `SOIREE_INTERNAL_TOKEN` from Secret `sharkwedding-app`.

1. Generate a new 32-byte hex token.

```sh
openssl rand -hex 32
```

2. Edit `manifests/sharkwedding/sharkwedding-app.enc.yaml` with SOPS and replace `SOIREE_INTERNAL_TOKEN`.

```sh
sops manifests/sharkwedding/sharkwedding-app.enc.yaml
```

3. Commit the change on a branch, open a pull request, and merge it.
4. Wait for ArgoCD to sync `sharkwedding`.
5. Restart both deployments so both pods load the new token together.

```sh
kubectl --context yornik-sharkshere -n sharkwedding rollout restart deploy/soiree deploy/soiree-public-invite
```

## Rotate the database password

WARNING: A mismatch between the role password in `soiree-pg` and `DATABASE_URL` in `sharkwedding` stops `soiree` from connecting.

1. Generate a new 32-byte hex password.

```sh
openssl rand -hex 32
```

2. Update `stringData.password` in `manifests/soiree/role-sharkwedding.enc.yaml` with SOPS.
3. Update the password inside `stringData.DATABASE_URL` in `manifests/sharkwedding/sharkwedding-app.enc.yaml` with SOPS.
4. Commit both files in one pull request and merge it.
5. Wait for ArgoCD to sync `soiree` and `sharkwedding`.
6. Restart `soiree` so it opens fresh connections with the new password.

```sh
kubectl --context yornik-sharkshere -n sharkwedding rollout restart deploy/soiree
```

## Troubleshoot guest OTP or public page errors

1. Check readiness on `soiree-public-invite`.

```sh
kubectl --context yornik-sharkshere -n sharkwedding get pods
kubectl --context yornik-sharkshere -n sharkwedding logs deploy/soiree-public-invite --tail=100
```

2. If `/readyz` fails, check `soiree` logs for internal listener `:8081` or database errors.

```sh
kubectl --context yornik-sharkshere -n sharkwedding logs deploy/soiree --tail=100
```

3. If OTP verification returns HTTP 403 for a valid guest, check Traefik logs for a `fail2ban-invite` ban on `/api/v1/otp/verify`.
4. If OTP emails fail to send, verify `RESEND_API_KEY` in `sharkwedding-app.enc.yaml` and confirm Resend lists `sharkwedding.men` as active.
5. Check Prometheus metrics on both pods when traffic spikes or upstream errors increase.

```sh
kubectl --context yornik-sharkshere -n sharkwedding port-forward svc/soiree-public-invite 9090:9090
curl -fsS http://127.0.0.1:9090/metrics | grep '^spi_'
```
