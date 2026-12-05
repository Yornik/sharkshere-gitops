# Traefik gets no certificate for a new host

**Date:** 2026-12-05
**Component:** `traefik` (ACME resolver `letsencrypt`), the `livekit` Application
**Severity:** none. A new host answered no TLS for 12 minutes, before any user used it

## Effect

`https://rtc.finfra.party` answered `000` after the `livekit` Application synced. curl reported `TLS alert: unrecognized name`. Traefik had no certificate for the host, so it rejected the name in the TLS handshake.

## Cause

2 events, one after the other, each made Traefik request a certificate that failed:

1. At 18:41:10 Traefik requested the certificate. The DNS record did not exist yet. ExternalDNS runs every 5 minutes. Let's Encrypt answered `no valid A records found`.
2. At 18:47:56 the restart of Traefik started a new pod. The pod requested the certificate at 18:48:14. Let's Encrypt fetched the challenge at 18:48:22. The pod became Ready at 18:48:23. At 18:48:22 the Service had no ready endpoint, so the challenge got no answer. The error was `Error getting validation data`.

Traefik does not retry a failed request. A restart repeats the second case, because the request starts about 14 seconds after launch and the pod needs about 27 seconds to become Ready.

## Correction

Delete the IngressRoute of the host while Traefik is Ready. ArgoCD creates it again from git. Traefik sees a new router and requests the certificate again. The certificate was issued at 18:52:08.

The steps are in [`../runbooks/livekit.md`](../runbooks/livekit.md#a-new-host-has-no-certificate). The action is a command on the cluster that git cannot express, so this file records it.

## Prevention

- Create the DNS record first. Merge the record, wait for ExternalDNS, then merge the route. For a new host in an existing change, expect the delete step.
- Do not restart Traefik to fix a missing certificate.
- A readiness delay shorter than the ACME start delay would remove the race. No change is made for this yet.

## Evidence

- Traefik log, 18:41:10: `no valid A records found for rtc.finfra.party`.
- Traefik log, 18:48:22: `Error getting validation data`. Pod `Ready` at 18:48:23.
- `curl -v`: `TLS alert, unrecognized name` before the correction. `200` on `/healthz` after it.
