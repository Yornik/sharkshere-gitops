# Ingress HA and TLS runbook

Use this runbook to verify public ingress redundancy, add a public HTTPS domain, and recover from certificate, DANE, proxy or jump-host failures. All commands use `--context yornik-sharkshere`.

## Documents

| Document | Content |
|---|---|
| [`../tech/load-balancing.md`](../tech/load-balancing.md) | 4-layer architecture, failover sequence and single points of failure. |
| [`../tech/monitoring.md`](../tech/monitoring.md) | Prometheus targets, ServiceMonitors and ingress alert rules. |
| [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) | Tailnet-only admin UIs that bypass Traefik. |
| [`../incidents/2026-12-29-talos-115-rolling-upgrade-ingress-downtime.md`](../incidents/2026-12-29-talos-115-rolling-upgrade-ingress-downtime.md) | Root cause of the 2026-12-29 ingress outage. |

## A. Verify full ingress HA parity

Run this check after a cluster upgrade, a Traefik update, or a jump-host Ansible run.

1. Check that 2 Traefik pods run on distinct nodes and the PDB allows 1 disruption:

   ```console
   kubectl --context yornik-sharkshere -n traefik get pods -o wide
   kubectl --context yornik-sharkshere -n traefik get pdb
   ```

   Expected result: 2 `traefik-*` pods in `1/1 Running` on different `NODE` values, and `ALLOWED DISRUPTIONS: 1`.

2. Check that both Tailscale ingress proxies run on distinct nodes:

   ```console
   kubectl --context yornik-sharkshere -n tailscale get pods -l tailscale.com/parent-resource-ns=traefik -o wide
   ```

   Expected result: `ts-traefik-*` and `ts-traefik-secondary-*` are `1/1 Running` on different `NODE` values.

3. Check that all 22 `cert-manager` Certificates report `Ready=True`:

   ```console
   kubectl --context yornik-sharkshere get certificates -A
   ```

   Expected result: every Certificate shows `READY: True`.

4. Probe HTTPS directly against both Hetzner jump hosts:

   ```console
   curl -fsSI --resolve yornik.eu:443:78.47.240.158 https://yornik.eu/ | head -n 5
   curl -fsSI --resolve yornik.eu:443:77.42.94.152 https://yornik.eu/ | head -n 5
   ```

   Expected result: both hosts return `HTTP/2 200` with a valid certificate from `letsencrypt-prod`.

## B. Add a new public HTTPS domain

1. If the domain uses a new DNS zone, enable DNSSEC in Cloudflare and publish the `DS` record at the registrar first.

2. Verify live DNSSEC validation before you merge the manifests:

   ```console
   dig +short DS <zone> @1.1.1.1
   dig +dnssec +noall +comments <zone> SOA @1.1.1.1
   ```

   Expected result: `DS` returns a record and the `SOA` flags include `ad`.

3. Add ExternalDNS annotations on the application `Service` (`target: jump.fedishark.eu`). For a zone apex, add an entry in `manifests/external-dns/dns-records.yaml` instead.

4. Create `manifests/<app>/certificate.yaml` referencing `ClusterIssuer/letsencrypt-prod` with `algorithm: ECDSA`, `size: 384` and `rotationPolicy: Always`.

5. Point the application `IngressRoute` `spec.tls.secretName` at the `Secret` created by that `Certificate`.

6. Add the hostname to `targets.tsv` in `manifests/external-dns/configmap-dane-updater-script.yaml`.

7. Add the hostname to `manifests/traefik-config/security-txt-nginx.conf` and re-sign `security.txt` with `./scripts/sign-security-txt.sh`.

8. Open a pull request, merge it, and wait for the `Certificate` to become `Ready=True`.

9. Run `dane-updater` once by hand to publish the TLSA record immediately:

   ```console
   kubectl --context yornik-sharkshere -n external-dns create job --from=cronjob/dane-updater dane-updater-manual
   kubectl --context yornik-sharkshere -n external-dns wait --for=condition=complete job/dane-updater-manual --timeout=180s
   dig @1.1.1.1 +short _443._tcp.<host> TLSA
   ```

   Expected result: one `3 1 1 <sha256>` TLSA record matching the served certificate.

## C. Diagnose a certificate renewal or TLS failure

Use this procedure when `CertManagerCertNotReady`, `CertManagerCertExpirySoon`, `CertManagerCertExpiryCritical`, `CertManagerControllerAbsent` or `TraefikCertExpirySoon` fires.

1. List any `Certificate`, `CertificateRequest`, `Order` or `Challenge` that is not ready:

   ```console
   kubectl --context yornik-sharkshere get certificate,certificaterequest,order,challenge -A
   ```

2. Describe the failing `Certificate` and its latest `Challenge`:

   ```console
   kubectl --context yornik-sharkshere -n <namespace> describe certificate <name>
   kubectl --context yornik-sharkshere -n <namespace> describe challenge
   ```

3. Read logs from both `cert-manager` controller pods to find the error from the elected leader:

   ```console
   kubectl --context yornik-sharkshere -n cert-manager logs -l app.kubernetes.io/component=controller --tail=80
   ```

4. If a DNS-01 challenge stalls on Cloudflare, check the API token Secret and TXT propagation:

   ```console
   kubectl --context yornik-sharkshere -n cert-manager get secret cloudflare-dns01-credentials
   dig @1.1.1.1 +short _acme-challenge.<host> TXT
   ```

5. If `cert-manager` shows `Ready=True` but `TraefikCertExpirySoon` still fires, compare the `Secret` serial against the certificate served by Traefik:

   ```console
   kubectl --context yornik-sharkshere -n <namespace> get secret <tls-secret> -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -dates -serial
   echo | openssl s_client -servername <host> -connect 78.47.240.158:443 2>/dev/null | openssl x509 -noout -dates -serial
   ```

6. If Traefik serves an old serial after `cert-manager` renewed the `Secret`, perform a rolling restart of Traefik:

   ```console
   kubectl --context yornik-sharkshere -n traefik rollout restart deploy/traefik
   kubectl --context yornik-sharkshere -n traefik rollout status deploy/traefik
   ```

   NOTE: `maxUnavailable: 0` and `minAvailable: 1` keep 1 Traefik pod serving during the restart.

## D. Diagnose a DANE TLSA mismatch or stale updater

Use this procedure when `DaneUpdaterStale` fires or a client reports a DANE TLSA mismatch.

1. Check the `dane-updater` CronJob schedule, suspend flag and recent Jobs:

   ```console
   kubectl --context yornik-sharkshere -n external-dns get cronjob dane-updater
   kubectl --context yornik-sharkshere -n external-dns get jobs --sort-by=.metadata.creationTimestamp | grep dane-updater | tail -n 5
   ```

2. Read the log of the latest failed or completed Job:

   ```console
   kubectl --context yornik-sharkshere -n external-dns logs job/<job-name>
   ```

3. Compare the live certificate SPKI SHA-256 hash against the published Cloudflare TLSA record:

   ```console
   echo | openssl s_client -servername <host> -connect 78.47.240.158:443 2>/dev/null | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256
   dig @1.1.1.1 +short _443._tcp.<host> TLSA
   ```

   Expected result: both commands print the same 64-character SHA-256 hex digest.

4. Trigger a manual sync job if the hashes differ or `dane-updater-cache` is stale:

   ```console
   kubectl --context yornik-sharkshere -n external-dns create job --from=cronjob/dane-updater dane-updater-manual
   kubectl --context yornik-sharkshere -n external-dns wait --for=condition=complete job/dane-updater-manual --timeout=180s
   kubectl --context yornik-sharkshere -n external-dns logs job/dane-updater-manual
   ```

   NOTE: `TLSA` records carry a 3600-second TTL. Wait for recursive resolver caches to expire before re-testing from outside.

## E. Recover a degraded Tailscale proxy or Traefik replica

Use this procedure when `TraefikNotRedundant`, `TraefikAllReplicasDown`, `TailscaleIngressProxyDegraded` or `TailscaleIngressProxiesDown` fires.

1. Inspect pod status and scheduling events in namespaces `traefik` and `tailscale`:

   ```console
   kubectl --context yornik-sharkshere -n traefik get pods -o wide
   kubectl --context yornik-sharkshere -n tailscale get pods -l tailscale.com/parent-resource-ns=traefik -o wide
   kubectl --context yornik-sharkshere -n traefik describe pods -l app.kubernetes.io/name=traefik | grep -A 8 Events:
   ```

2. Check that all 4 Talos nodes are `Ready` and schedulable:

   ```console
   kubectl --context yornik-sharkshere get nodes
   ```

   NOTE: Required `podAntiAffinity` blocks a second Traefik pod or a second ingress proxy pod if fewer than 2 nodes are schedulable.

3. Check Tailnet Lock for an unsigned proxy node key on a trusted signing host (such as host `hermes`):

   ```console
   tailscale lock status
   ```

4. If a `traefik` or `traefik-2` proxy node appears under locked-out peers, sign its node key:

   ```console
   tailscale lock sign nodekey:<key-from-lock-status>
   ```

5. Verify both `traefik` and `traefik-2` show online on the tailnet and answer on `:443`:

   ```console
   tailscale status | grep -E 'traefik|jump-eu'
   ```

## F. Repair a Hetzner jump host or HAProxy scrape

Use this procedure when `HAProxyBackendServerDown`, `HAProxyBackendAllServersDown` or `HAProxyJumpHostScrapeDown` fires.

1. Check HAProxy and Tailscale status on the affected jump host (`jump-eu-central` or `jump-eu-north`):

   ```console
   ssh ansible@<jump-host-ip> 'systemctl status haproxy tailscaled --no-pager'
   ssh ansible@<jump-host-ip> 'tailscale status | grep -E "traefik|jump-eu"'
   ```

2. Check the HAProxy built-in Prometheus endpoint on the tailnet IP of the jump host:

   ```console
   ssh ansible@<jump-host-ip> 'curl -fsS http://$(tailscale ip -4):8405/metrics | grep -E "^haproxy_(server_status|backend_active_servers)"'
   ```

   Expected result: `haproxy_backend_active_servers{proxy="traefik_https"}` reports `2`, and both `traefik` and `traefik-2` report `state="UP"` equal to `1`.

3. CAUTION: Do not edit `/etc/haproxy/haproxy.cfg` by hand. The next Ansible run overwrites it. If the configuration drifted, apply `playbooks/site.yml` from `sharkshere-ansible`:

   ```console
   ansible-playbook -i inventory/hosts.ini playbooks/site.yml -l <jump-host-name>
   ```

4. If `HAProxyJumpHostScrapeDown` fires while step 2 passes on the jump host, check the cluster egress proxies and Tailnet Lock:

   ```console
   kubectl --context yornik-sharkshere -n monitoring get svc haproxy-jump-eu-central haproxy-jump-eu-north
   kubectl --context yornik-sharkshere -n tailscale get pods | grep haproxy-jump
   tailscale lock status
   ```

5. Confirm that the Tailscale ACL policy permits `tag:k8s` to reach `tag:jump-host` on TCP port `8405`.
