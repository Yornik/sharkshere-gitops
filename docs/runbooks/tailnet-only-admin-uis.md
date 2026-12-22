# Tailnet-only admin interfaces

ArgoCD, Grafana, Alertmanager, ArchiSteamFarm, qBittorrent, Seerr, Sonarr, Radarr, Prowlarr, MeTube, Shelfmark, the
Vaultwarden admin panel, the TrueNAS web interface, the boiler page of shelly-control, the
secure-file-share control page, the ARTEX console and PancakeSlicer are reachable on
the tailnet only, over HTTPS. This file
says how to reach them, how to activate a new proxy device, what changed, and
how to undo the change.

| Service | Address | Public route |
|---|---|---|
| ArgoCD | `https://argocd.hedgehog-wage.ts.net` | `/api/webhook` only |
| Grafana | `https://grafana.hedgehog-wage.ts.net` | none |
| Alertmanager | `https://alertmanager.hedgehog-wage.ts.net` | none |
| ArchiSteamFarm | `https://asf.hedgehog-wage.ts.net` | none |
| qBittorrent | `https://qbittorrent.hedgehog-wage.ts.net` | none |
| Seerr | `https://requests.hedgehog-wage.ts.net` | none |
| Sonarr | `https://sonarr.hedgehog-wage.ts.net` | none |
| Radarr | `https://radarr.hedgehog-wage.ts.net` | none |
| Prowlarr | `https://prowlarr.hedgehog-wage.ts.net` | none |
| MeTube | `https://metube.hedgehog-wage.ts.net` | none |
| Shelfmark | `https://shelfmark.hedgehog-wage.ts.net` | none |
| Vaultwarden admin | `https://vaultwarden-admin.hedgehog-wage.ts.net/admin` | the vault only, not `/admin` |
| TrueNAS | `https://nas.hedgehog-wage.ts.net` | none |
| Shelly control (boiler) | `https://boiler.hedgehog-wage.ts.net` | none |
| secure-file-share control | `https://secure-share-control.hedgehog-wage.ts.net` | none |
| ARTEX | `https://artex.hedgehog-wage.ts.net` | none |
| PancakeSlicer | `https://pancakeslicer.hedgehog-wage.ts.net` | none |

## How to reach them

1. Join the device to the tailnet.
2. Open the address from the table above.

NOTE: Use the full name. An `http://` address redirects to HTTPS on the same
name. A short name such as `grafana` redirects to `https://grafana/`. The
proxy sends no certificate for that name. The browser shows a TLS protocol
error, such as `ERR_SSL_PROTOCOL_ERROR`, not a certificate warning.

The `argocd` CLI also uses the tailnet address:

```sh
argocd login argocd.hedgehog-wage.ts.net
```

If the login fails, run this command:

```sh
argocd login argocd.hedgehog-wage.ts.net --grpc-web
```

## How to activate a new proxy device

Each address is a proxy device that the Tailscale operator runs. Each new or
replaced Ingress gets a new device from the operator. Tailnet Lock blocks a
new device until a trusted key signs it.

NOTE: The same rule holds for a new name. If a device called `nas` already
exists, remove it before you merge. If you do not, the new device joins as
`nas-1`.

### Before you merge a change that replaces a proxy

These steps stop the new device from joining with a suffix such as
`grafana-1`. The operator deletes the old device only after the old proxy
stops. The new device can join first, while the old one still holds the name.

WARNING: The address is unreachable from the moment you remove the old device
until you sign the new one. The old proxy cannot join the tailnet again. If
the merge is delayed, the outage is longer.

1. In the Tailscale admin console, find the old device with that name.
2. Remove that device.
3. Merge the change.

### After the merge

WARNING: The address is unreachable until you sign the new device. ArgoCD
keeps syncing in the meantime, so a merge on GitHub still reaches the cluster.

1. Open a terminal on a device that holds a trusted Tailnet Lock key.
2. List the blocked devices:

   ```sh
   tailscale lock status
   ```

3. Find the line for the new device under "locked out by tailnet lock".
4. Sign that device with its node key:

   ```sh
   tailscale lock sign nodekey:<key>
   ```

5. Check the device name:

   ```sh
   tailscale status | grep -E 'grafana|alertmanager|argocd|asf|qbittorrent|requests|sonarr|radarr|prowlarr|metube|shelfmark|vaultwarden-admin|boiler|artex|pancakeslicer| nas(-[0-9]+)? '
   ```

Expected result: each name is as in the table above, without a suffix.

If a name has a suffix such as `grafana-1`, the old device still held the
name when the new one joined.

1. If the old device is still listed in the Tailscale admin console, remove it.
2. Rename the new device in the admin console to the name without the suffix.

The proxy follows the new name and gets a certificate for it.

## What changed

- The Tailscale operator publishes each UI through a Tailscale Ingress:
  `manifests/argocd-config/ingress-tailnet.yaml` and
  `manifests/monitoring/ingress-grafana-tailnet.yaml`. The proxy ends TLS with
  a certificate for the ts.net name and redirects port 80 to HTTPS.
- Until 2026-10-13 the operator published each Service directly. That proxy
  forwarded port 80 only, so a browser that tried HTTPS first timed out.
  Grafana's Service keeps `tailscale.com/expose: "false"` in
  `apps/values.yaml`, so the old proxy does not come back.
- The public IngressRoute for Grafana is removed.
- Alertmanager had no address outside the cluster. Since 2026-10-21 it has
  `manifests/monitoring/ingress-alertmanager-tailnet.yaml`, and
  `alertmanagerSpec.externalUrl` makes the alert e-mail link to it. It has no
  public route and no public DNS record.
- The public IngressRoute for ArgoCD matches `/api/webhook` only.
- ArchiSteamFarm and qBittorrent use `manifests/asf/ingress-tailnet.yaml` and
  `manifests/qbittorrent/ingress-tailnet.yaml`. Their public IngressRoutes
  are removed, and so are the external-dns annotations on their Services.
- Seerr, Sonarr, Radarr and Prowlarr use `manifests/seerr/ingress-tailnet.yaml`,
  `manifests/sonarr/ingress-tailnet.yaml`, `manifests/radarr/ingress-tailnet.yaml`
  and `manifests/prowlarr/ingress-tailnet.yaml`. They have no public route and no
  public DNS record. See [`seerr-sonarr.md`](seerr-sonarr.md).
- The Vaultwarden admin panel uses
  `manifests/vaultwarden/ingress-admin-tailnet.yaml`. The public route for
  `passwords.yornik.eu` excludes `/admin`.
- The TrueNAS web interface uses `manifests/truenas-ui/`. The NAS is not in
  the cluster, so the Ingress points at a small nginx pod that relays TCP to
  `192.168.1.42:443`. It has no public route and no public DNS record. See
  [`truenas-ui.md`](truenas-ui.md).
- The boiler page of shelly-control uses
  `manifests/shelly-control/ingress-tailnet.yaml`. It has no public route
  and no public DNS record. The page has no login. The proxy has the tag
  `tag:boiler`, not `tag:k8s`. See
  [`shelly-control.md`](shelly-control.md).

The public DNS records for `grafana.`, `asf.` and `qbittorrent.fedishark.eu`
still exist. ExternalDNS runs with `--policy=upsert-only`: it does not delete a
record, so removing the annotation stops it managing the record but does not
remove it. Traefik has no route for these names, so they return 404. Delete
the records and their `reg-` TXT records by hand in Cloudflare. With the
annotation gone, ExternalDNS does not create them again.

The record for `argocd.fedishark.eu` stays. GitHub sends the push webhook to
it and cannot join the tailnet.

## Why the webhook stays public

ArgoCD syncs within seconds of a merge because GitHub calls
`https://argocd.fedishark.eu/api/webhook`. Without that route ArgoCD falls
back to polling. The cluster still converges, but it takes up to 3 minutes.

WARNING: Do not widen the public match to the host alone. The path is the
security boundary. A host-only match puts the API and the UI back on the
internet.

## What this change gives up

Tailnet traffic does not pass through Traefik. The shared `security-headers`,
`fail2ban` and `rate-limit` middleware do not apply to it. The tailnet is the
boundary instead. Traffic is encrypted by WireGuard.

The middleware still applies to the public ArgoCD webhook route.

Each application keeps its own login, except Alertmanager and Shelly control:

| Application | Gate on the tailnet |
|---|---|
| ArchiSteamFarm | `IPCPassword` |
| qBittorrent | The WebUI login. It bans an address after repeated failed logins. The Traefik `basicAuth` layer no longer applies. |
| Seerr | The Jellyfin sign-in. The first visitor to a new Seerr becomes the administrator, so finish the setup wizard first. |
| Sonarr | The Sonarr login. The deployment sets `SONARR__AUTH__REQUIRED=Enabled`, so the login also applies to pod addresses. The first visitor to a new Sonarr creates the login, so create it first. |
| Radarr | The Radarr login. The deployment sets `RADARR__AUTH__REQUIRED=Enabled`, so the login also applies to pod addresses. The first visitor to a new Radarr creates the login, so create it first. |
| Prowlarr | The Prowlarr login. The deployment sets `PROWLARR__AUTH__REQUIRED=Enabled`, so the login also applies to pod addresses. The first visitor to a new Prowlarr creates the login, so create it first. |
| Vaultwarden admin | The admin token |
| Alertmanager | None. The tailnet is the only gate. A tailnet device can read alerts and create silences. |
| TrueNAS | The TrueNAS login. See [`truenas-ui.md`](truenas-ui.md) for the settings that keep it safe. |
| Shelly control | None. The tailnet policy grant for `tag:boiler` is the only gate. A device that the grant allows can change the rules and switch the boiler. The service answers only to its ts.net name, so a page from another site in the browser cannot use it. See [`shelly-control.md`](shelly-control.md). |
| ARTEX | The console login. The first visit claims the instance with the one-time setup token. See [`artex.md`](artex.md). |
| PancakeSlicer | None. The tailnet policy grant for `tag:pancakeslicer` is the only gate. The app serves no login; the token store stays empty. See [`pancakeslicer.md`](pancakeslicer.md). |
| Shelfmark | None. The tailnet policy grant for `tag:k8s` is the only gate until you create a local admin under **Settings** and enable Local auth. See [`shelfmark.md`](shelfmark.md). |

CAUTION: Alertmanager has no login. A device on the tailnet can silence every
alert. Keep the tailnet limited to your own devices. To add a gate, use
`alertmanagerSpec.web` basic auth or a Tailscale ACL on the proxy device.

CAUTION: The boiler page has no login. A device that reaches it can switch a
1.1 kW boiler. The 2 jump hosts on the internet are tailnet devices. A rule
for `tag:k8s` lets them reach other proxies. The boiler proxy therefore has a
tag of its own, `tag:boiler`. Only the tailnet policy grant for `tag:boiler`
decides who reaches it. See
[`shelly-control.md`](shelly-control.md#1-the-tailnet-policy).

## How to undo the change

The change has 2 commits. Revert them in this order. A revert of the second
commit before the first one conflicts.

| Order | Commit | What its revert does |
|---|---|---|
| 1 | `feat(security): serve the tailnet admin UIs over HTTPS` | Returns to the HTTP-only Service proxies on the tailnet. |
| 2 | `feat(security): move the ArgoCD UI and Grafana to the tailnet` | Restores the public IngressRoutes and the `grafana.fedishark.eu` record. |

ArgoCD keeps reconciling while its UI is unreachable. The UI is not needed to
apply a revert. If the webhook is also broken, ArgoCD picks the change up on
its next poll.

### Undo the TrueNAS change

Do not revert one commit. Later commits edit the same files, so a revert
stops with conflicts. Remove the Application in 1 pull request:

1. Delete the entry `truenas-ui` from `apps/values.yaml`.
2. Delete the directory `manifests/truenas-ui/`.
3. Delete `manifests/truenas-ui/**` from the Renovate rule `nas relay nginx`
   in `renovate.json5`.
4. Delete the rows and the diagram edge for `truenas-ui` from
   `docs/tech/README.md`. Set the counts in `README.md` and
   `docs/tech/README.md` back.
5. Merge the pull request.

ArgoCD removes the Application and its namespace, and the operator removes the
proxy device. If the device `nas` stays in the Tailscale admin console, remove
it. Nothing else depended on it. The NAS settings in
[`truenas-ui.md`](truenas-ui.md) can stay.

### Undo the ArchiSteamFarm and qBittorrent change

Revert `feat(security): move ArchiSteamFarm and qBittorrent to the tailnet`.
The revert restores the public IngressRoutes and the external-dns
annotations. The public routes do not need the tailnet.

### Reach a UI without the tailnet

Use this to get in at once, before or instead of a revert.

1. Forward a local port to the UI:

   ```sh
   kubectl --context yornik-sharkshere -n argocd port-forward svc/argocd-server 8080:80
   kubectl --context yornik-sharkshere -n monitoring port-forward svc/kube-prometheus-stack-grafana 3000:80
   kubectl --context yornik-sharkshere -n monitoring port-forward svc/kube-prometheus-stack-alertmanager 9093:9093
   kubectl --context yornik-sharkshere -n asf port-forward svc/asf 1242:1242
   kubectl --context yornik-sharkshere -n jellyfin port-forward svc/qbittorrent 8081:8080
   kubectl --context yornik-sharkshere -n jellyfin port-forward svc/shelfmark 8084:8084
   kubectl --context yornik-sharkshere -n truenas-ui port-forward svc/truenas-ui 8443:443
   kubectl --context yornik-sharkshere -n pancakeslicer port-forward svc/pancakeslicer 6868:6868
   ```

2. Open the local address: `http://localhost:8080` for ArgoCD,
   `http://localhost:3000` for Grafana, `http://localhost:9093` for
   Alertmanager, `http://localhost:1242` for
   ArchiSteamFarm, `http://localhost:8081` for qBittorrent,
   `http://localhost:8084` for Shelfmark,
   `https://localhost:8443` for TrueNAS or `http://localhost:6868` for
   PancakeSlicer. The browser warns about the
   self-signed certificate of the NAS. At home, open `https://192.168.1.42`
   without the port-forward.

### If a Tailscale Ingress does not publish its address

Use this if the fault is in the Ingress, for example when HTTPS is not
enabled for the tailnet.

NOTE: The revert makes new proxy devices. Sign them as in
[How to activate a new proxy device](#how-to-activate-a-new-proxy-device).

1. Revert commit 1.
2. Open a pull request with the revert.
3. Merge the pull request.
4. Wait for ArgoCD to sync.

### If the tailnet itself fails

Use this if the Tailscale operator, the tailnet or the Tailnet Lock key is the
fault. The public routes do not need the tailnet.

CAUTION: Put both reverts in 1 pull request. If ArgoCD syncs revert 1 alone,
the Grafana Service gets `tailscale.com/expose: "true"`. Server-side apply can
keep that value after revert 2, and an HTTP-only proxy device stays.

1. Revert commit 1.
2. Revert commit 2.
3. Open 1 pull request with both reverts.
4. Merge the pull request.
5. Wait for ArgoCD to sync.

### If ArgoCD itself is not reconciling

Apply the reverted ArgoCD manifests by hand. `kubectl apply` does not delete
objects, and the tailnet Ingress keeps the name `argocd` while it exists.

NOTE: The delete in step 1 waits until the operator removes the device. If the
operator is down, the delete does not finish. Remove the device in the
Tailscale admin console instead.

NOTE: This path covers ArgoCD only. The Grafana settings are in the
kube-prometheus-stack Helm values, and only ArgoCD applies them.

1. Delete the tailnet Ingress:

   ```sh
   kubectl --context yornik-sharkshere -n argocd delete ingress argocd-server-tailnet
   ```

2. Apply the reverted manifests:

   ```sh
   kubectl --context yornik-sharkshere apply -k manifests/argocd-config/
   ```

## How to check the result

Run the first 2 checks on a device that uses MagicDNS.

1. Confirm the tailnet addresses answer over HTTPS.

```sh
curl -sSI https://argocd.hedgehog-wage.ts.net/ | head -1
curl -sSI https://grafana.hedgehog-wage.ts.net/login | head -1
curl -sSI https://asf.hedgehog-wage.ts.net/ | head -1
curl -sSI https://qbittorrent.hedgehog-wage.ts.net/ | head -1
curl -sSI https://requests.hedgehog-wage.ts.net/ | head -1
curl -sSI https://sonarr.hedgehog-wage.ts.net/ | head -1
curl -sSI https://radarr.hedgehog-wage.ts.net/ | head -1
curl -sSI https://prowlarr.hedgehog-wage.ts.net/ | head -1
curl -sSI https://nas.hedgehog-wage.ts.net/ | head -1
curl -sSI https://boiler.hedgehog-wage.ts.net/ | head -1
curl -sSI https://pancakeslicer.hedgehog-wage.ts.net/ | head -1
curl -sSI https://shelfmark.hedgehog-wage.ts.net/api/health | head -1
```

Each command returns `200`, or a redirect to a login page. The first request after a new device can take
some seconds, because the proxy gets its certificate then.

2. Confirm that HTTP redirects to HTTPS.

```sh
curl -sSI http://grafana.hedgehog-wage.ts.net/ | head -1
```

The command returns `301`.

3. Confirm the public host serves the webhook path and nothing else.

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://argocd.fedishark.eu/
curl -sS -o /dev/null -w '%{http_code}\n' https://argocd.fedishark.eu/api/webhook
```

The first command returns 404. The second returns 400 or 405, because the
webhook rejects a request with no GitHub payload. Both results show the route
is correct.

4. Confirm the closed public hosts serve nothing.

```sh
for h in grafana asf qbittorrent; do
  curl -sS -o /dev/null -w "$h %{http_code}\n" https://$h.fedishark.eu/
done
```

Each line ends in `404`. The records still resolve until they are deleted by
hand; see [What changed](#what-changed).

5. After you delete the records, confirm that they are gone.

```sh
dig +short grafana.fedishark.eu asf.fedishark.eu qbittorrent.fedishark.eu
```

The command returns nothing.

## Open items

- `manifests/monitoring/middleware-fail2ban-grafana.yaml` is no longer
  referenced by any IngressRoute. It is kept so that restoring a public
  Grafana route needs one file, not two.
- `middleware-fail2ban-asf.yaml`, the 2 `middleware-redirect-https.yaml`
  files and qBittorrent's `middleware-auth.yaml` are no longer referenced.
  They are kept for the same reason.
- `url` in `bootstrap/argocd/argocd-cm-patch.yaml` is still
  `https://argocd.fedishark.eu`. ArgoCD uses it for links and SSO callbacks,
  not for a local login. A change needs the manual bootstrap apply.
- GitLab is unchanged. The GitLab Runner reaches GitLab at
  `https://git.yornik.eu/`, so closing that host needs the Runner repointed
  at in-cluster Service DNS first. Do that in its own change.
