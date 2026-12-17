# Incidents
- 2026-12-16 [The Flannel to Cilium migration window, and every action git cannot express](2026-12-16-cilium-migration.md) - the planned window with the unplanned follow-ups. The record lists the hibernation, the reboots, the helm install before adoption, the rollback, and every restart that git cannot express.
- 2026-12-17 [The Cilium pod addressing changed what the gluetun firewall auto-detects, and the qBittorrent WebUI went dark](2026-12-17-gluetun-firewall-cilium-pod-addressing.md) - gluetun accepted the pod subnet under Flannel by side effect. Under Cilium it detected the gateway /32, so port 8080 fell to the DROP policy and the WebUI answered 502. The fix lists 8080 in FIREWALL_INPUT_PORTS.
- 2026-12-17 [The CNI window left the network crawling, and Traefik could not download its plugin at boot](2026-12-17-traefik-fail2ban-plugin-download-cni-window.md) - the fail2ban hosts answered 404 for about 24 minutes. The plugin download failed through the degraded network. A restart after the MTU fix restored the hosts.

This directory keeps one file for each incident or each significant finding on the cluster.

The write-ups follow a fixed structure: Date, Effect, Cause, Correction, Prevention, Evidence. Sentences are short. Each sentence gives one fact. The source of each write-up is a comment in `apps/values.yaml` or a change that an operator made and recorded.

| Date | File | Effect |
|---|---|---|
| 2026-12-17 | [cilium-mtu-tailscale-proxy-throughput.md](2026-12-17-cilium-mtu-tailscale-proxy-throughput.md) | The Cilium MTU auto-detect used tailscale0 and the proxy pods fragmented |
| 2026-07-10 | [openproject-seeder-job-immutable.md](2026-07-10-openproject-seeder-job-immutable.md) | OpenProject was down after a chart update |
| 2026-07-10 | [gitlab-backup-pg-dump-version.md](2026-07-10-gitlab-backup-pg-dump-version.md) | GitLab backup job could not dump the database |
| 2026-07-10 | [loki-chunks-cache-oversized.md](2026-07-10-loki-chunks-cache-oversized.md) | Loki reserved 9.8 GiB of memory for a cache with a 0.3 % hit rate |
| not recorded | [grafana-rwo-multi-attach.md](grafana-rwo-multi-attach.md) | Grafana rollout stopped on a volume that only one node can attach |
| 2026-09-08 | [gitlab-valkey-rollingupdate-multi-attach.md](2026-09-08-gitlab-valkey-rollingupdate-multi-attach.md) | Valkey rollout stopped on a volume that only one node can attach, then the correction was rejected by the API server |
| 2026-09-09 | [prometheus-release-label-selector.md](2026-09-09-prometheus-release-label-selector.md) | A monitor without the `release` label is invisible to Prometheus |
| 2026-09-17 | [stale-checkout-bootstrap-apply.md](2026-09-17-stale-checkout-bootstrap-apply.md) | A stale checkout rolled ArgoCD and its Redis backwards; one cache replica could not start |
| 2026-09-18 | [external-dns-annotation-prefix.md](2026-09-18-external-dns-annotation-prefix.md) | An auto-merged minor bump stopped ExternalDNS publishing anything, silently, for days |
| 2026-09-29 | [qbittorrent-middleware-order.md](2026-09-29-qbittorrent-middleware-order.md) | A failed qBittorrent login skipped fail2ban and rate-limit, and got no security headers |
| 2026-10-11 | [backup-prune-transient-delete-504.md](2026-10-11-backup-prune-transient-delete-504.md) | One object storage timeout made a week of alerts for a problem that corrected itself |
| 2026-10-12 | [truenas-update-readonly-pv-remount.md](2026-10-12-truenas-update-readonly-pv-remount.md) | A storage update turned 6 volumes read-only; the Postgres instance that reported Ready was the one blocking repair |
| 2026-10-13 | [readonly-alert-cleared-while-volume-broken.md](2026-10-13-readonly-alert-cleared-while-volume-broken.md) | 2 more volumes turned read-only a day later, and the alert written to catch them cleared itself while they stayed broken |
| 2026-10-21 | [renovate-frozen-by-tag-suffix.md](2026-10-21-renovate-frozen-by-tag-suffix.md) | Renovate opened no bump for a pinned image for 8 months, and nothing reported the gap |
| 2026-10-21 | [gitlab-backup-object-storage-504.md](2026-10-21-gitlab-backup-object-storage-504.md) | The GitLab backup Job failed while it copied object storage buckets, so the repository dump never reached the bucket |
| 2026-10-21 | [privatebin-disabled-php2shell-rce.md](2026-10-21-privatebin-disabled-php2shell-rce.md) | PrivateBin, the only public PHP service, taken offline during the unpatched php2shell PHP core RCE |
| 2026-10-23 | [argocd-drops-endpointslice-from-git.md](2026-10-23-argocd-drops-endpointslice-from-git.md) | ArgoCD skips an `EndpointSlice` from git, so the first design for the TrueNAS web interface on the tailnet would have shown nothing |
| 2026-10-23 | [qbittorrent-dns-search-domain.md](2026-10-23-qbittorrent-dns-search-domain.md) | qBittorrent resolved no host names, so DHT had 0 nodes and magnet links never got their metadata |
| 2026-10-23 | [truenas-smb-proxy-default-tag.md](2026-10-23-truenas-smb-proxy-default-tag.md) | The SMB proxy device joined the tailnet with the shared tag `tag:k8s`, so each rule for that tag would cover the NAS login after a signature |
| 2026-10-26 | [bootstrap-bump-without-apply-note.md](2026-10-26-bootstrap-bump-without-apply-note.md) | A Redis bump to `bootstrap/` merged with the `automerge` label and no apply note, so git moved and the cluster did not |
| 2026-10-29 | [cnpg-image-frozen-at-creation.md](2026-10-29-cnpg-image-frozen-at-creation.md) | The 4 Postgres clusters stayed on the image of their creation day, 18.3 or 18.4, while 18.6 was out, and git, ArgoCD and Renovate showed nothing |
| 2026-11-01 | [democratic-csi-rolling-tag.md](2026-11-01-democratic-csi-rolling-tag.md) | Pre-incident: the storage driver ran the rolling tag `latest` with pull policy `Always`, so a moved tag would have stopped all provisioning on TrueNAS 25.10, and no bot or review could see it. Found and corrected before it failed |
| 2026-11-01 | [truenas-27-update-readonly-pv-again.md](2026-11-01-truenas-27-update-readonly-pv-again.md) | The TrueNAS 27 update turned the iSCSI volumes of 3 Postgres clusters read-only for the second time; the instance that looked Ready blocked the rebuild again, and the same repair fixed it |
| 2026-11-01 | [jellyfin-health-probe-timeout.md](2026-11-01-jellyfin-health-probe-timeout.md) | Jellyfin answered "no available server" for 2 minutes while it rescanned its libraries, because the health probe waited 1 second |
| 2026-11-14 | [openproject-chart-bump-waits-for-seeder-ttl.md](2026-11-14-openproject-chart-bump-waits-for-seeder-ttl.md) | Every OpenProject chart update waited 3.5 to 25 hours behind its seeder Job, with ArgoCD in a ComparisonError, and nothing reported it |
| 2026-11-28 | [tuwunel-legacy-port-crashloop.md](2026-11-28-tuwunel-legacy-port-crashloop.md) | The Tuwunel pod crash-looped on its first boot on `TUWUNEL_PORT`, an image-baked env var the repository did not set, and no CI check could see it |
| 2026-11-28 | [tuwunel-renovate-variant-downgrade.md](2026-11-28-tuwunel-renovate-variant-downgrade.md) | A Renovate digest bump moved the Tuwunel pin from the x86-64-v3 manifest to the baseline amd64 one of the same index; the pod runs either way, so nothing was red |
| 2026-11-28 | [matrix-argocd-sync-crd-group.md](2026-11-28-matrix-argocd-sync-crd-group.md) | A new Middleware shipped with the dead `traefik.containo.us` group, so the ArgoCD sync of the whole matrix app retried and the merged OIDC change never reached the cluster; every schema validator skips Traefik CRDs, so no check was red |
| 2026-11-29 | [tuwunel-backup-no-shell.md](2026-11-29-tuwunel-backup-no-shell.md) | The nightly backup never worked: the distroless server image has no shell, so the SIGUSR2 trigger exec failed on both attempts of the first run, and a Docker Hub pull stall kept the failure unreported for about 12 hours |
| 2026-11-29 | [nas-restart-tuwunel-readonly-rocksdb.md](2026-11-29-nas-restart-tuwunel-readonly-rocksdb.md) | A NAS restart turned tuwunel's RocksDB zvol read-only and Matrix went down for an hour, while the hibernated Postgres clusters came back with zero repairs |
| 2026-11-29 | [qbittorrent-started-before-vpn.md](2026-11-29-qbittorrent-started-before-vpn.md) | qBittorrent opened its sockets while gluetun was still reconnecting, so DHT had 0 nodes and no new torrent got its metadata for almost 5 days; a restart hit the same race, and nothing reported it |
| 2026-11-29 | [recyclarr-9-removed-sync-config.md](2026-11-29-recyclarr-9-removed-sync-config.md) | A hand-merged major bump to Recyclarr 9 removed `sync --config`, so the CronJob could not sync; every check passed, and the first run after a config change found it |
| 2026-12-08 | [jellyfin-anilist-matches-live-action.md](2026-12-08-jellyfin-anilist-matches-live-action.md) | The AniList plugin matched live-action series by title; Mr. Robot showed the poster of a Korean CGI film, 10 entries had wrong tags, and Chucky was split into 6 series |
| 2026-11-30 | [foundry-readonly-rootfs-mountpoints.md](2026-11-30-foundry-readonly-rootfs-mountpoints.md) | The foundry pod crash-looped at its first start: a read-only rootfs refused the mkdir for the projected token mountpoint, and no CI check can see an image filesystem |
| 2026-12-02 | [traefik-fail2ban-plugin-yaegi.md](2026-12-02-traefik-fail2ban-plugin-yaegi.md) | The fail2ban plugin v0.9.1 failed to compile in Traefik's interpreter, so Traefik dropped its routes and 8 public hosts answered 404 for about 45 hours, with no alert |
| 2026-12-03 | [slaapkamer-tuya-session-wedge.md](2026-12-03-slaapkamer-tuya-session-wedge.md) | A wedged Tuya 3.4 module accepted TCP but closed every new local session for 3 hours, with key, IP and protocol all verified correct; only a wall power cycle recovered it |
| 2026-12-05 | [traefik-acme-race-new-host.md](2026-12-05-traefik-acme-race-new-host.md) | A new host had no certificate for 12 minutes, because Traefik does not retry a failed request and a restart repeats the race |
| 2026-12-05 | [livekit-twirp-route-missing.md](2026-12-05-livekit-twirp-route-missing.md) | Every call stayed on "Connecting" with `500 Unable to create room on SFU`, because `lk-jwt-service` needs the SFU admin API on the public host and the route did not exist |
| 2026-12-05 | [hermes-host-migration.md](2026-12-05-hermes-host-migration.md) | The rsync move of the Hermes home to a new netcup image broke kubectl, two Python venvs and the cluster-health cron for about 40 minutes |
| 2026-12-06 | [hermes-backup-offsite-gap.md](2026-12-06-hermes-backup-offsite-gap.md) | One unreadable WAL salvage file made the backup cron abort before the upload step, so the S3 bucket got no object for two nights, and no check watched the bucket |
| 2026-12-07 | [slaapkamer-woonkamer-tuya-wedge-recurrence.md](2026-12-07-slaapkamer-woonkamer-tuya-wedge-recurrence.md) | Both Tuya units wedged within three hours despite the poll backoff, and the cron alert dedup hid the second unit from the report for a day |
| 2026-12-10 | [lk-jwt-automerged-breaking-minor.md](2026-12-10-lk-jwt-automerged-breaking-minor.md) | An automerged minor removed the standalone mode of the MatrixRTC token service, so the pod crash-looped for about an hour; the runbook had warned in prose, no rule enforced it, and the merge sat 12 hours before the sync applied it |
| 2026-12-14 | [foundry-backup-oversized-put.md](2026-12-14-foundry-backup-oversized-put.md) | The nightly tarball grew past the 5 GB single-PUT limit of the object storage, so the upload failed at HTTP 400 with the reason discarded, and the stranded tarball held the data volume at 92 percent |
| 2026-12-14 | [talos-ako-s53-nic-link-flap.md](2026-12-14-talos-ako-s53-nic-link-flap.md) | A flapping 2.5GbE interface dropped the iSCSI sessions, failed the etcd health check, and Talos removed the control-plane static pods; the API server outage force-stopped both Postgres primaries cluster-wide for 3 minutes |

## How to add an incident

1. Copy the structure of an existing file.
2. Name the file `YYYY-MM-DD-<short-name>.md`. If the date is not known, omit the date prefix.
3. Add one row to the table above.
4. Put the correction in the manifest as a comment. Point the comment to this directory.
