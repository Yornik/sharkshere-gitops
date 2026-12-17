# The CNI window left the network crawling, and Traefik could not download its plugin at boot

**Date:** 2026-12-17
**Component:** Traefik v3.7.4, fail2ban plugin, the Cilium migration window of 2026-12-16
**Severity:** degraded service. The public hosts behind a fail2ban middleware answered 404 for about 24 minutes. Bitwarden clients could not sync. No data loss.

## Effect

Between about 00:11 and 00:35 UTC, these public hosts answered the Traefik bare 404:

- `passwords.yornik.eu` - Bitwarden clients could not sync
- `todo.yornik.eu`
- `pub.fedishark.eu`

The Traefik log showed the same "invalid middleware" error for the routers of `vaultwarden`, `vikunja`, `gotosocial`, `matrix`, `foundry`, `argocd`, `soiree`, `go-practice` and `secure-file-share`. Hosts without a fail2ban middleware kept working: `jelly.yornik.eu` answered 302 with `server: Kestrel` through the full chain.

## Cause

This is the same 404 surface as the 2026-12-02 incident, but the cause differs. The plugin pin was correct (v0.11.0, PR #764). The pod network was the problem.

The Traefik pod that came up after the node reboot roll (start 00:11:47) tried to download the plugin through the degraded network. The Cilium MTU defect of the same night had the pod routes at 1230, and the tailscale proxy pods fragmented their WireGuard datagrams; bulk transfers crawled at about 75 to 97 KB/s. The plugin catalog call failed at 00:12:09:

```text
{"level":"error","plugins":["fail2ban"],"error":"unable to set up plugins
environment: unable to install plugin fail2ban: unable to download plugin
github.com/tomMoulard/fail2ban: failed to call servi..."}
```

With the plugin not installed, Traefik disabled it and dropped every router that references a fail2ban middleware. See `2026-12-17-cilium-mtu-tailscale-proxy-throughput.md` for the MTU defect itself.

## Correction

A rollout restart of the `traefik` Deployment at 00:34:38 UTC, after the MTU correction had landed and the network ran at full speed again. This is a cluster-only action and this section records it. The new pod downloaded the plugin and rebuilt its routers. The user confirmed all fail2ban hosts back up at about 00:36 UTC.

The restart was the second cluster-only action of the window. The first was the node reboot roll. Both recover the declared state; neither changes it.

## Prevention

- A CNI change that degrades the network breaks every workload that downloads something at boot, and it breaks them silently. After any window that touches the network, verify one download-dependent boot: the Traefik plugin line is the canary.
- The 2026-12-02 prevention list still stands: treat "Plugins are disabled because an error has occurred." in a fresh Traefik startup log as page-worthy, and add a public canary GET to the health cron.
- The order matters: restore the network first, then restart the download-dependent workloads. A restart before the MTU fix would have failed the same way.

## Evidence

- `kubectl -n traefik logs pod/traefik-559b7b5f9d-4n4rg`: the download failure at 00:12:09 UTC, quoted above.
- The same log: "invalid middleware" errors for the routers named in the Effect section.
- `curl https://passwords.yornik.eu/`: HTTP 404, body "404 page not found", no `server` header, in 0.15 s - the Traefik bare 404, not a backend error.
- `curl https://jelly.yornik.eu/`: HTTP 302 with `server: Kestrel` - the chain itself was healthy.
- `kubectl -n traefik get pods`: `traefik-559b7b5f9d-vpt2v` READY false since 23:21:33 UTC, a leftover of the earlier restart wave.
- After the restart: the user confirmed all fail2ban hosts up at about 00:36 UTC.
