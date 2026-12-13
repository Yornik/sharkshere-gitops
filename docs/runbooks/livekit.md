# LiveKit (MatrixRTC) runbook

This runbook covers calls for the Matrix homeserver `finfra.party`: the LiveKit SFU on the jump host `jump-eu-central` and the token service `lk-jwt-service` in the namespace `livekit`. The homeserver: [`../tech/matrix.md`](../tech/matrix.md).

## What runs where

| Part | Where |
|---|---|
| SFU (LiveKit server) | systemd unit `livekit` on `jump-eu-central`. Ansible role `livekit` in `sharkshere-ansible`. |
| Signalling port | TCP 7880 on the tailnet address of the jump host only. |
| Media | UDP 7882 and TCP 7881 on the public address of the jump host. Clients connect there directly. |
| Token service | `deploy/lk-jwt-service`, port 8080, namespace `livekit`. |
| Public host | `https://rtc.finfra.party`. `/rtc` and `/twirp/` go to the SFU. The token paths go to `lk-jwt-service`. |
| Egress Service | `svc/livekit-sfu`. The Tailscale operator makes `spec.externalName` point to its proxy. |
| Shared key | Secret `livekit-app` here and `livekit_api_key` / `livekit_api_secret` in Ansible. |

The Foundry VTT module `avclient-livekit` can use this SFU too. The
wiring lives in [`foundryvtt.md`](foundryvtt.md#g-audio-and-video).

## Application service mode

Since 0.11.0, the token service runs as an application service of
Tuwunel. Tuwunel forwards the `rtc/livekit` client and federation
endpoints to it (MSC4512). The token service checks the room
membership of every caller through Tuwunel (MSC4502) before it signs
a token.

The trust rests on 2 tokens. They live in 2 SOPS files with the same
values:

| File | Who reads it |
|---|---|
| `manifests/matrix/lk-jwt-registration.enc.yaml` | Tuwunel, as the registration file in `/appservices` |
| `manifests/livekit/lk-jwt-as.enc.yaml` | The token service, as the env values `LIVEKIT_AS_TOKEN` and `LIVEKIT_HS_TOKEN` |

Rotate the tokens:

1. Generate 2 values:

   ```sh
   openssl rand -hex 32
   ```

   Run the command twice. Use 1 value for each token.

2. Write both files with `sops`.
3. Merge. ArgoCD updates both Secrets.

CAUTION: No reloader watches the Secrets. Neither pod restarts on
its own. Restart both Deployments after the sync. The Tuwunel
Deployment uses `Recreate`. Matrix is down for the restart of the
pod.

4. Restart both Deployments:

   ```sh
   kubectl --context yornik-sharkshere -n matrix rollout restart deploy/tuwunel
   kubectl --context yornik-sharkshere -n livekit rollout restart deploy/lk-jwt-service
   ```

Check after the restart:

```sh
kubectl --context yornik-sharkshere -n livekit get pods
kubectl --context yornik-sharkshere -n matrix get pods
```

Expected result: both pods Ready. Then send `!admin appservices list`
in the admin room. Expected result: the list names `lk-jwt-service`.

The image ships no directories, so the token service takes its tokens
from env values, not from a file mount. See the header comment of
`manifests/livekit/deployment-lk-jwt.yaml`.

The SFU reports dropped participants to
`https://rtc.finfra.party/sfu_webhook`, signed with the shared API
key. The SFU-side webhook setting lives in `sharkshere-ansible`.
Verified live on 2026-12-10: a real call published audio. The SFU
journal shows 4 event types delivered with status 200:
track_published, track_unpublished, participant_left and
room_finished. The LIVEKIT_SANITY_CHECK_INTERVAL_SECONDS fallback
poll is gone since then. The webhook is the only channel.

## Why the SFU is on the jump host

The edge forwards TCP only and the Hetzner firewall opens no public UDP. An SFU in the cluster would put 3 layers of NAT between the client and the media, and it would advertise the home IP address. On the jump host, the public address is on the interface. The media does not cross the home uplink.

NOTE: `rtc.node_ip` takes 1 IPv4 address. Media uses `jump-eu-central` only. There is no failover to `jump-eu-north`.

## First deploy

Do the steps in this order. Each step has a check.

1. Apply the firewall rules in `jumpingsharks` (UDP 7882, TCP 7881). Merge and apply the Ansible role from `sharkshere-ansible`. Use the same key and secret as this repository.

2. Check the SFU:

   ```sh
   ssh ansible@78.47.240.158 'systemctl is-active livekit; ss -lntu | grep -E "7880|7881|7882"'
   ```

   Expected result: `active`, and listeners on 7880 (tailnet address only), 7881 (TCP) and 7882 (UDP).

   If the state is `activating`, read the log with `sudo journalctl -u livekit -n 20`. The error `netlinkrib: address family not supported by protocol` means the unit does not allow `AF_NETLINK`.

   Read the buffer limits from `/proc`. A user without root has no `sysctl` in the path:

   ```sh
   ssh ansible@78.47.240.158 'cat /proc/sys/net/core/rmem_max /proc/sys/net/core/wmem_max'
   ```

   Expected result: `7500000` twice.

3. Merge the pull request for this directory. ArgoCD creates the namespace `livekit`.

4. Check the pods and the egress proxy:

   ```sh
   kubectl -n livekit get pods,svc
   kubectl -n tailscale get pods | grep livekit
   ```

   Expected result: `lk-jwt-service` ready, and 1 egress proxy pod for `livekit-sfu`.

5. Check the token service through the edge:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://rtc.finfra.party/healthz
   ```

   Expected result: `200`. If the answer is `000` or a certificate error, read [A new host has no certificate](#a-new-host-has-no-certificate). Do not restart Traefik.

6. Check the signalling path:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://rtc.finfra.party/rtc/validate
   ```

   Expected result: `401` from the SFU. A plain `GET /rtc` answers `404`. That is the answer of LiveKit to a request that is not a WebSocket upgrade. A `502` means the tailnet policy blocks `tag:k8s` from `tag:jump-host` on port 7880.

7. Switch the homeserver on. Add this variable to `manifests/matrix/deployment-tuwunel.yaml` in a separate pull request:

   ```yaml
   - name: TUWUNEL_WELL_KNOWN__LIVEKIT_URL
     value: "https://rtc.finfra.party"
   ```

   WARNING: Write the full `https://` URL. Tuwunel v2.1.0 accepts a host without a scheme. Web clients then send the OpenID token to the wrong host.

   CAUTION: The Deployment uses `Recreate`. Matrix is down for the restart of the pod.

8. Check the transports with an access token of a user:

   ```sh
   curl -s -H "Authorization: Bearer $TOKEN" https://finfra.party/_matrix/client/v1/rtc/transports
   ```

   Expected result: an entry of type `livekit` with `livekit_service_url` `https://rtc.finfra.party`.

9. Start a call between 2 accounts. Use 1 account on a mobile network.

NOTE: Clients cache the transport list for 1 day. Sign out and in, or restart the app, before you decide that the call does not work.

## A new host has no certificate

Traefik requests a certificate when it sees a new router. If the request fails, Traefik does not retry it. This happens in 2 cases:

- The DNS record does not exist yet. ExternalDNS runs every 5 minutes.
- Traefik is not Ready yet. After a restart, the pod is Ready about 27 seconds after it starts, and Traefik requests the certificate about 14 seconds after it starts. The CA then fetches the challenge from a Service with no ready endpoint. See [`../incidents/2026-12-05-traefik-acme-race-new-host.md`](../incidents/2026-12-05-traefik-acme-race-new-host.md).

A restart of Traefik does not fix the second case. Make Traefik see a new router while it is Ready:

1. Check that DNS resolves:

   ```sh
   dig +short @1.1.1.1 rtc.finfra.party A
   ```

2. Check that Traefik is Ready:

   ```sh
   kubectl --context yornik-sharkshere -n traefik get pods
   ```

3. Delete the IngressRoute. ArgoCD creates it again from git within seconds:

   ```sh
   kubectl --context yornik-sharkshere -n livekit delete ingressroute livekit
   ```

4. Wait 30 seconds, then check the host:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://rtc.finfra.party/healthz
   ```

   Expected result: `200`. If not, read the cause in the log: `kubectl --context yornik-sharkshere -n traefik logs deploy/traefik | grep rtc.finfra.party`.

## Rotate the key

The key pair exists in 2 places. Rotate both in 1 session.

1. Generate a new pair on a machine with the repository:

   ```sh
   KEY="API$(openssl rand -hex 6)"; SECRET="$(openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-43)"
   ```

2. Put the pair in the SOPS file of this repository:

   ```sh
   sops manifests/livekit/livekit-app.enc.yaml
   ```

3. Put the same pair in `sharkshere-ansible/inventory/group_vars/jump_hosts/secrets.sops.yml` and run the playbook for `jump-eu-central`.

4. Restart the token service after ArgoCD syncs the Secret:

   ```sh
   kubectl -n livekit rollout restart deploy/lk-jwt-service
   ```

Expected result: a new call connects. A call in progress drops.

## Known limits

- `lk-jwt-service` creates the room through the admin API at `https://rtc.finfra.party/twirp/`. If the route is missing, `/sfu/get` answers 500 and the call stays on "Connecting". The log of `lk-jwt-service` shows `CreateLiveKitRoom: ... twirp error (status 404)`.

- The IngressRoute serves `/sfu_webhook` on the public host. The SFU signs each call with the shared API key. The SFU-side webhook setting lives in `sharkshere-ansible`. Verified live on 2026-12-10: each event type answered 200.
- Membership checks go to the in-cluster Tuwunel Service through `LIVEKIT_CS_API_URL_OVERRIDES`. They do not leave the cluster. The legacy endpoints still serve clients that call the public host directly.
- Upstream ships breaking changes in minor bumps. Read the README at the tag before every bump. The 0.11.0 minor removed the standalone mode.
- Embedded TURN is off. A client that cannot use UDP connects over ICE-TCP on port 7881.
