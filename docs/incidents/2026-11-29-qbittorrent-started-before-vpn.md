# qBittorrent started before the VPN and downloaded nothing for almost 5 days

**Date:** 2026-11-29
**Component:** `qbittorrent` Deployment, gluetun sidecar
**Severity:** no new downloads for 4 days and 19 hours, no loss of data

## Effect

From 2026-11-24 19:16 UTC to 2026-11-29 14:48 UTC, no new torrent got its metadata. Each new torrent stayed at "downloading metadata" in Sonarr and Radarr. qBittorrent showed 0 DHT nodes and "External IP: N/A".

7 torrents waited:

| Added (UTC) | Torrent | Requested by |
|---|---|---|
| 2026-11-24 20:52 | `You.Can.See.Everything.2026.REPACK2.1080p…-CHORTLE` | Radarr |
| 2026-11-28 00:51 | `Fellow.Travelers.S01.2160p.PMTP.WEB-DL…-NTb` | Sonarr, through a Seerr request |
| 2026-11-28 17:20 | `[ToonsHub] Kashita Maryoku wa Revo Barai de Kyousei Choushuu S01E09…` | Sonarr |
| 2026-11-28 18:06 | `[AnoZu] Magic Repo Man… S01E09…` | Sonarr |
| 2026-11-29 13:54 | `The.Borgias.S01.1080p.SSHOW.WEB-DL…-BULTOR` | Sonarr |
| 2026-11-29 13:56 | `The Borgias S03 Season 3 COMPLETE 720p HDTV x264-PublicHD` | Sonarr |
| 2026-11-29 14:42 | `[AnoZu] Overgeared S01E10…` | Sonarr |

The swarms were alive. A UDP scrape from the pod on 2026-11-29 gave 310 seeders for the Kashita episode, 132 for Overgeared and 9 for Fellow Travelers.

The VPN was up the whole time. gluetun reported `running`, and the exit address was a Mullvad server in Amsterdam. Name resolution worked for each DHT bootstrap name with `getaddrinfo`, so the fault of [`2026-10-23-qbittorrent-dns-search-domain.md`](2026-10-23-qbittorrent-dns-search-domain.md) was not back. A DHT ping from a test socket on the `tun0` address got a reply.

Nothing reported the stop. Sonarr shows "downloading metadata" as a normal queue state.

## Cause

qBittorrent opened its sockets while gluetun was still connecting. Both containers were in `containers`, so the kubelet started them together.

On 2026-11-24 Renovate merged #715 at 19:15 UTC, a bump of qBittorrent from 5.3.0 to 5.3.1. The pod started at 19:15:58 UTC:

1. gluetun connected to a Mullvad IPv6 endpoint at 19:16:07 UTC. Its startup health check failed after 6 seconds.
2. qBittorrent started at 19:16:11 UTC and opened its listen sockets.
3. gluetun connected again at 19:16:13 UTC, to a second IPv6 endpoint. That check failed too.
4. gluetun connected to an IPv4 endpoint at 19:16:20 UTC. That tunnel passed the health check at 19:16:21 UTC.
5. qBittorrent kept the sockets of step 2. Its DHT found 0 nodes, and no tracker reply reached it. It did not recover in 4 days and 19 hours.

The exact failure inside qBittorrent is not known. 3 facts point to the moment the sockets open, not to the version or to the port:

- The restart on 2026-11-29 at 14:34 UTC hit the same race. gluetun connected 4 times, and qBittorrent started between the first 2 attempts. DHT stayed at 0 nodes.
- At 14:48:01 UTC the listen port was changed in the WebUI, from 6881 to 27834. qBittorrent opened new sockets on a tunnel that was up. It detected its external IP at 14:48:09 UTC.
- A DHT ping from the `tun0` address with source port 6881 got a reply. The port is not blocked.

The race is older than 5.3.1. The start of 5.3.0 on 2026-11-06 at 16:10 UTC detected its external IP only 14 hours later. That start recovered by itself.

gluetun reconnects at each start because it tries IPv6 endpoints first. `IsIPv6Supported` in `internal/netlink/ipv6.go` of gluetun v3.41.3 accepts any IPv6 route that is not loopback. The pod has only a link-local `fe80::/64` route on `eth0`, and that counts. Each IPv6 endpoint fails its health check after about 6 seconds.

## Correction

1. The Deployment was restarted on 2026-11-29 at 14:34 UTC. This did not correct the fault, because qBittorrent started during the reconnects again. The Radarr film got its metadata from a peer and finished at 14:38 UTC. The Sonarr torrents stayed at "downloading metadata".
2. The listen port was changed in the WebUI at 14:48 UTC. qBittorrent opened new sockets. Fellow Travelers and Overgeared started to download within 2 minutes.
3. gluetun becomes a native sidecar in `manifests/qbittorrent/deployment.yaml`. It moves to `initContainers` with `restartPolicy: Always` and a `startupProbe` on its health server at `127.0.0.1:9999`.
   - The health server answers 500 until the first health check of a tunnel passes. `errHealthcheckNotRunYet` in `internal/healthcheck/handler.go` of gluetun sets that.
   - The kubelet starts qBittorrent only after the startup probe passes. qBittorrent then opens its sockets on a tunnel that works.
   - The probe checks every 5 seconds for up to 5 minutes. On 2026-11-29 the tunnel was healthy 21 seconds after the start of gluetun.
   - A sidecar stops after the main containers. qBittorrent saves its resume data while the tunnel is still up.
4. The `qbittorrent` and `qbittorrent-proxy` Services get port numbers in `targetPort`, not port names. The named ports sit on the gluetun container, which is now in `initContainers`. A number does not depend on how the endpoint controller looks up names in init containers.

The change restarts the pod once. Running torrents pause for about 1 minute.

5. The listen port becomes 27834 in git, to match the change in the WebUI. `patch-config` writes `Session\Port=27834` to `qBittorrent.conf`. `FIREWALL_VPN_INPUT_PORTS`, the container ports and the `qbittorrent` Service use 27834.
6. The `qbittorrent` Application gets `argocd.argoproj.io/compare-options: ServerSideDiff=false` in `apps/values.yaml`. After the merge of #746 it stayed in a `ComparisonError`:

```
error running server side apply in dryrun mode for resource Service/qbittorrent: Service "qbittorrent" is invalid: [spec.ports[3].name: Duplicate value: "bittorrent", spec.ports[4].name: Duplicate value: "bittorrent-udp"]
```

The server-side dry run merges list items by key: ports by number, containers by name. It kept the 6881 ports next to the 27834 ports, and gluetun in `containers` next to gluetun in `initContainers`. The client-side diff uses the last applied configuration and drops the old items. A client-side `kubectl apply --dry-run=server` of the new Deployment gave `patch-config` and `gluetun` in `initContainers` and only `qbittorrent` in `containers`.

NOTE: Mullvad does not forward ports, so no peer connects in through the listen port. The number matters only for the firewall rule of gluetun and for the Service.

## Prevention

- A start with the tunnel down cannot happen again. The startup probe holds qBittorrent until the tunnel passes its health check.
- A reconnect of gluetun while qBittorrent runs is not covered. gluetun restarts the tunnel if a health check fails, and qBittorrent keeps its sockets. If DHT drops to 0 nodes after a reconnect, bind qBittorrent to the interface `tun0`, so that it opens its sockets again when the interface comes back.
- The IPv6 attempts cost about 20 seconds at each start. They are not corrected here.
- No alert fires when torrents stay at "downloading metadata". An alert on the age of the oldest Sonarr or Radarr queue item in that state can catch the next stop.
- To check by hand, read the status bar of the WebUI. "External IP: N/A" or "DHT: 0 nodes" a few minutes after a start means the sockets do not work. Change the listen port, or restart the pod once the tunnel is up.

## Evidence

- The Sonarr queue on 2026-11-29: every torrent added after 2026-11-24 at `queued`, "qBittorrent is downloading metadata". The Radarr queue showed the same for its film.
- The log of gluetun from 2026-11-24, in UTC: `Connecting to [2a0c:59c0:18::a20f]:51820` at 19:16:07, `restarting VPN because it failed to pass the healthcheck … lookup github.com: i/o timeout` at 19:16:13, a second IPv6 endpoint at 19:16:13 with the same failure at 19:16:20, an IPv4 endpoint at 19:16:20, `Public IP address is …` at 19:16:21.
- The log of qBittorrent, in UTC: `qBittorrent v5.3.1 started` at 19:16:11 on 2026-11-24 and at 14:34:53 on 2026-11-29. No `Detected external IP` after either start. `Trying to listen on … 0.0.0.0:27834` at 14:48:01, then `Detected external IP` at 14:48:09.
- The log of gluetun from 2026-11-29, in UTC: connections at 14:34:47, 14:34:54, 14:35:00 and 14:35:07. `Public IP address is …` at 14:35:08.
- The older log files of qBittorrent: `qBittorrent v5.3.0 started` at 16:10 UTC on 2026-11-06, the first `Detected external IP` at 06:20 UTC on 2026-11-07.
- DHT pings from the qBittorrent container to `router.bittorrent.com`, `dht.transmissionbt.com` and `dht.libtorrent.org`, bound to the `tun0` address: a reply for source ports 6881, 6882, 6889, 27835 and 41234. Bound to the `eth0` address: `Operation not permitted`, because the gluetun firewall drops it.
- UDP scrapes of `tracker.opentrackr.org`, `open.stealth.si` and `tracker.torrent.eu.org` from the container, for the info hashes in `BT_backup`.
- The gluetun source at tag `v3.41.3`: `internal/netlink/ipv6.go`, `internal/healthcheck/handler.go` and `internal/vpn/tunnelup.go`.
