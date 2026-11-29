# qBittorrent started before the VPN and downloaded nothing for almost 5 days

**Date:** 2026-11-29
**Component:** `qbittorrent` Deployment, gluetun sidecar
**Severity:** no new downloads for 4 days and 19 hours, no loss of data

## Effect

From 2026-11-24 19:16 UTC to 2026-11-29 14:34 UTC, no new torrent got its metadata. Each new torrent stayed at "downloading metadata" in Sonarr and Radarr. Torrents that had their metadata before 2026-11-24 were not affected.

6 torrents waited:

| Added (UTC) | Torrent | Requested by |
|---|---|---|
| 2026-11-24 20:52 | `You.Can.See.Everything.2026.REPACK2.1080p…-CHORTLE` | Radarr |
| 2026-11-28 00:51 | `Fellow.Travelers.S01.2160p.PMTP.WEB-DL…-NTb` | Sonarr, through a Seerr request |
| 2026-11-28 17:20 | `[ToonsHub] Kashita Maryoku wa Revo Barai de Kyousei Choushuu S01E09…` | Sonarr |
| 2026-11-28 18:06 | `[AnoZu] Magic Repo Man… S01E09…` | Sonarr |
| 2026-11-29 13:54 | `The.Borgias.S01.1080p.SSHOW.WEB-DL…-BULTOR` | Sonarr |
| 2026-11-29 13:56 | `The Borgias S03 Season 3 COMPLETE 720p HDTV x264-PublicHD` | Sonarr |

The VPN was up the whole time. gluetun reported `running`, the exit address was a Mullvad server in Amsterdam, and `curl https://www.google.com` from the pod returned 200. Name resolution worked, so the fault of [`2026-10-23-qbittorrent-dns-search-domain.md`](2026-10-23-qbittorrent-dns-search-domain.md) was not back.

qBittorrent sent almost nothing through the tunnel. In 20 seconds `tun0` carried 3 packets in and 4 packets out. Nothing reported the stop. Sonarr shows "downloading metadata" as a normal queue state.

## Cause

gluetun and qBittorrent started at the same time, and qBittorrent did not wait for the tunnel.

1. The pod started on 2026-11-24 at 19:15:58 UTC. Both containers were in `containers`, so the kubelet started them together.
2. gluetun connected to a Mullvad IPv6 endpoint at 19:16:07 UTC. Its startup health check failed after 6 seconds, so it connected again at 19:16:13 UTC, again to an IPv6 endpoint.
3. qBittorrent started at 19:16:11 UTC, between those 2 attempts. It opened its listen sockets on the addresses of that moment.
4. gluetun connected a third time at 19:16:20 UTC, to an IPv4 endpoint. That tunnel passed the health check at 19:16:21 UTC.
5. qBittorrent kept running on the state of its start. It reached no peers and no DHT nodes after that.

The exact failure inside qBittorrent is not known. The restart on 2026-11-29 hit the same race: gluetun connected 4 times, and qBittorrent started between the first 2 attempts. That start worked. So the race does not fail every time, and a start that loses it stays broken until the next restart.

gluetun reconnects at each start because it tries IPv6 endpoints first. `IsIPv6Supported` in `internal/netlink/ipv6.go` of gluetun v3.41.3 accepts any IPv6 route that is not loopback. The pod has only a link-local `fe80::/64` route on `eth0`, and that counts. The pod has no IPv6 route to the internet, so each IPv6 endpoint fails its health check after about 6 seconds.

## Correction

1. Restart the Deployment on 2026-11-29 at 14:34 UTC, by hand:

```bash
kubectl -n jellyfin rollout restart deploy/qbittorrent
```

Within 2 minutes `tun0` carried 1.47 GB in 20 seconds. The Radarr film got its metadata and finished at 14:38 UTC.

2. Make gluetun a native sidecar in `manifests/qbittorrent/deployment.yaml`. gluetun moves to `initContainers` with `restartPolicy: Always` and a `startupProbe` on its health server at `127.0.0.1:9999`.

- The health server answers 500 until the first health check of a tunnel passes. `errHealthcheckNotRunYet` in `internal/healthcheck/handler.go` of gluetun sets that.
- The kubelet starts qBittorrent only after the startup probe passes. qBittorrent then starts on a tunnel that works.
- The probe checks every 5 seconds for up to 5 minutes. On 2026-11-29 the tunnel was healthy 21 seconds after the start of gluetun.
- A sidecar stops after the main containers. qBittorrent saves its resume data while the tunnel is still up.

3. Give the `qbittorrent` and `qbittorrent-proxy` Services port numbers in `targetPort`, not port names. The named ports sit on the gluetun container, which is now in `initContainers`. A number does not depend on how the endpoint controller looks up names in init containers.

The change restarts the pod once. Running torrents pause for about 1 minute.

## Prevention

- A start with the tunnel down cannot happen again. The startup probe holds qBittorrent until the tunnel passes its health check.
- A reconnect of gluetun while qBittorrent runs is not covered. gluetun restarts the tunnel if a health check fails, and qBittorrent keeps its sockets. No such reconnect happened from 2026-11-24 to 2026-11-29. If one happens, bind qBittorrent to the interface `tun0`, so that it opens its sockets again when the interface comes back.
- The IPv6 attempts cost about 20 seconds at each start. They are not corrected here.
- No alert fires when torrents stay at "downloading metadata". An alert on the age of the oldest Sonarr or Radarr queue item in that state can catch the next stop.
- To check the tunnel by hand, compare the `tun0` counters 20 seconds apart:

```bash
kubectl -n jellyfin exec deploy/qbittorrent -c gluetun -- sh -c 'grep tun0 /proc/net/dev; sleep 20; grep tun0 /proc/net/dev'
```

With active torrents, expect thousands of packets. A count below 10 means that qBittorrent does not use the tunnel.

## Evidence

- The Sonarr queue on 2026-11-29: every torrent added after 2026-11-24 at `queued`, "qBittorrent is downloading metadata". The Radarr queue showed the same for its film.
- The log of gluetun from 2026-11-24, in UTC: `Connecting to [2a0c:59c0:18::a20f]:51820` at 19:16:07, `restarting VPN because it failed to pass the healthcheck … lookup github.com: i/o timeout` at 19:16:13, a second IPv6 endpoint at 19:16:13 with the same failure at 19:16:20, an IPv4 endpoint at 19:16:20, `Public IP address is …` at 19:16:21.
- The log of qBittorrent: `qBittorrent v5.3.1 started` at 19:16:11 UTC, then `Successfully listening on IP` for each address.
- The `tun0` counters on 2026-11-29 before the restart: 131 MB in and 15 MB out over 4 days and 19 hours, and 3 packets in and 4 packets out over 20 seconds.
- The `tun0` counters after the restart: from 7.35 GB to 8.83 GB in over 20 seconds.
- The same race on 2026-11-29, in UTC: gluetun connected at 14:34:47, 14:34:54, 14:35:00 and 14:35:07. qBittorrent started at 14:34:53.
- The gluetun source at tag `v3.41.3`: `internal/netlink/ipv6.go`, `internal/healthcheck/handler.go` and `internal/vpn/tunnelup.go`.
