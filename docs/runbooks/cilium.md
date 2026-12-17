# Cilium CNI runbook

Cilium is the cluster CNI. This runbook holds the migration window, the
enforcement check and the rollback. The Application `cilium` in
`apps/values.yaml` installs the chart.

## Documents

| Document | Read it when |
|---|---|
| [`../tech/README.md`](../tech/README.md) | You need the cluster inventory or the CNI row. |
| [`../tech/database.md`](../tech/database.md) | You hibernate or resume a CNPG cluster. |
| [`go-practice.md`](go-practice.md) | You need the runner view of the enforcement check. |
| [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md) | You need the Alertmanager or Uptime Kuma UI. |
| [`nas.md`](nas.md) | A pod on an iSCSI volume does not come back. |
| [`../incidents/README.md`](../incidents/README.md) | You record an action that git cannot express. |

## Current state

- The chart source is `helm.cilium.io`. The entry `cilium` in
  `apps/values.yaml` holds the values. Renovate bumps the pin and opens
  1 pull request per bump.
- IPAM mode is `kubernetes`. Each Node object carries its own `/24` pod
  range (`10.244.x.0/24`). No Cilium IP pool exists.
- kube-proxy stays. Cilium kube-proxy replacement is a later change. Make
  it on its own pull request.
- The chart ships no CRDs. The operator registers the `cilium.io` CRDs at
  runtime. ArgoCD does not manage them.
- ServiceMonitors report the agent and the operator to Prometheus.
- Hubble Relay runs in `kube-system`. Port-forward and observe:

  ```sh
  kubectl --context yornik-sharkshere -n kube-system port-forward svc/hubble-relay 4245:80
  hubble observe --server localhost:4245
  ```

- Omni, not this repository, owns the config patch
  `500-disable-default-cni`. See the section "Omni config patch".

## Hubble Relay does not start after a full restart

A full cluster restart can leave one pod with a broken sandbox. The
symptom looks like a DNS outage. It is not.

The fingerprint:

- One pod restarts many times on the same pod IP. A container restart
  does not rebuild the sandbox.
- Fresh pods resolve names fine, even on the same node.
- The container exits with code 0, about 70 seconds after its start,
  after the log line `Stopping server...`. The kubelet reports reason
  `Completed`, not `Error`.

The fix is one pod delete. The new pod gets a new sandbox and a new IP:

```sh
kubectl --context yornik-sharkshere -n kube-system delete pod -l k8s-app=hubble-relay
```

Do not restart CoreDNS or debug the CNI first. Read
[`../incidents/2026-12-17-hubble-relay-stale-sandbox-dns.md`](../incidents/2026-12-17-hubble-relay-stale-sandbox-dns.md)
for the full record.

## What enforcement changes

WARNING: Cilium enforces every NetworkPolicy object in the cluster. No
CNI enforced them before 2026-12-16. The objects in `argocd` come from
the vendored ArgoCD install manifest in `bootstrap/argocd/install.yaml`.
A person wrote the objects in `artex`, `go-practice`,
`go-practice-runner` and `shelly-control`. If a pod cannot reach a
Service after the migration, read these objects first.

## How to check that the CNI enforces NetworkPolicy

1. List the DaemonSets in all namespaces:

   ```sh
   kubectl --context yornik-sharkshere get daemonsets -A
   ```

2. Call the runner from a pod in the `default` namespace:

   ```sh
   kubectl --context yornik-sharkshere -n default run np-test --rm -it --restart=Never --image=alpine:3.24 -- \
     wget -qO- -T 5 http://runner.go-practice-runner.svc.cluster.local:8081/healthz
   ```

3. Call the runner from a labeled pod in the `artex` namespace:

   ```sh
   kubectl --context yornik-sharkshere -n artex run np-test --rm -it --restart=Never --labels=app.kubernetes.io/name=artex --image=alpine:3.24 -- \
     wget -qO- -T 5 http://runner.go-practice-runner.svc.cluster.local:8081/healthz
   ```

   NOTE: The label makes the pod match the `artex-egress` rule, not only
   the default-deny. The probe then proves that the rule blocks the
   cluster ranges.

4. Spot-check the paths that the policies must keep open:

| Path | Check |
|---|---|
| Traefik to `go-practice-web:8080` | Open the public URL of go-practice. |
| `go-practice-web` to the runner `:8081` | Run 1 learner build. |
| The tailscale proxy to `shelly-control:9123` | Read the metrics endpoint over the tailnet. |
| `shelly-control` to `192.168.1.25:80` | Read the boiler page. |
| `artex` to `shared-pg:5432` | Start 1 artex task that reads the database. |
| Prometheus to each fenced namespace | Check `up` in Grafana. |

5. Record the result in `docs/tech/README.md`.

Expected result: step 1 shows `cilium` and no `kube-flannel`. Steps 2 and
3 get no answer within 5 seconds. Every path in the table works. If a
step gets an unexpected answer, the CNI does not enforce the objects.
Read [`go-practice.md`](go-practice.md) for the full procedure.

## Migration window

The window replaces the CNI. 2 facts drive the order. First, only a
reboot or a restart recreates a pod. A pod keeps the interface of the
CNI that created it. This is why the databases close first. Second, the
cluster must not install its own CNI. When no CNI runs, the pods of
ArgoCD have no network, so ArgoCD cannot sync. Install Cilium from a
workstation while no CNI runs. Merge after the install. ArgoCD then
adopts the release.

WARNING: The window interrupts every service in the cluster. Public
domains stay down for about 1 hour. Matrix goes down too. Move the
coordination chat to Discord before the window starts.

1. Confirm the backups. The last CNPG backup of each cluster must show no
   error. Read [`../tech/database.md`](../tech/database.md) for the check.

2. Silence the alerting:

   - Ask Hermes to pause the cluster-health job (id `b7cecc592ec5`).
   - Open the Alertmanager UI and silence all alerts for 2 hours. The
     address lives in [`tailnet-only-admin-uis.md`](tailnet-only-admin-uis.md).
   - Open the Uptime Kuma UI and set a maintenance window of 2 hours
     for the public domains.

3. Hibernate each CNPG cluster:

   ```sh
   kubectl --context yornik-sharkshere cnpg hibernate on gitlab-pg -n gitlab
   kubectl --context yornik-sharkshere cnpg hibernate on openproject-pg -n openproject
   kubectl --context yornik-sharkshere cnpg hibernate on shared-pg -n shared-pg
   kubectl --context yornik-sharkshere cnpg hibernate on soiree-pg -n soiree
   ```

   The operator drains each cluster for about 5 minutes. Do not retry
   when the plugin reports the requested state. Confirm the drain:

   ```sh
   for ns in gitlab openproject shared-pg soiree; do kubectl --context yornik-sharkshere get pods -n $ns -l cnpg.io/cluster; done
   ```

   Expected result: each command lists 0 pods. Do not start the next
   step before all 4 clusters drain.

4. Read the machine config of 1 node. Open the machine page in the Omni
   web interface, or run `talosctl --talosconfig <admin> -n <node> read
   /system/config.yaml`. Choose the patch form that matches the config:

   - The config holds a `KubeFlannelCNIConfig` document. Use patch form A.
   - The config holds `cluster.network.cni` instead. Use patch form B.

   Both forms live in the section "Omni config patch".

5. Apply the Omni config patch. Use the form that step 4 selected.

6. Delete the Flannel objects. Talos does not prune manifests that it
   applied before:

   ```sh
   kubectl --context yornik-sharkshere -n kube-system get ds,cm,sa,clusterrole,clusterrolebinding | grep -i flannel
   ```

   ```sh
   kubectl --context yornik-sharkshere -n kube-system delete ds/kube-flannel cm/kube-flannel-cfg sa/flannel clusterrole/flannel clusterrolebinding/flannel
   ```

   A `NotFound` error for an object on the list is fine.

7. Reboot the nodes, 1 at a time. Reboot the control-plane nodes first:

   ```sh
   talosctl --talosconfig <path-to-admin-talosconfig> -n <node-address> reboot
   ```

   Wait until the node answers again. On a control-plane node, also wait
   until this command reports etcd health:

   ```sh
   talosctl --talosconfig <path-to-admin-talosconfig> -n <node-address> etcd status
   ```

   NOTE: A node shows `NotReady` in kubectl for the rest of the window.
   No CNI runs, so kubelet reports the network as not ready. Do not
   wait for `Ready`.

   NOTE: The reboots also restart single-replica workloads that sit on
   iSCSI volumes: tuwunel, valkey, gitaly. They come back on their own
   after step 12. A client that does not come back needs a pod delete.
   See [`nas.md`](nas.md).

8. Confirm the cluster state. The workload pods report `NotReady`. This
   is expected: no CNI runs. The API server still answers, because it is
   a static pod. Do not merge the pull request yet.

9. Install Cilium from the workstation. Copy the values block of the
   entry `cilium` from `apps/values.yaml` into `cilium-values.yaml`.
   Use the same version and the same values, or ArgoCD shows a diff
   after the merge:

   ```sh
   helm repo add cilium https://helm.cilium.io/
   helm --kube-context yornik-sharkshere upgrade --install cilium cilium/cilium --version 1.20.5 -n kube-system -f cilium-values.yaml
   kubectl --context yornik-sharkshere -n kube-system get ds cilium
   kubectl --context yornik-sharkshere -n kube-system get deploy cilium-operator
   ```

   Expected result: 4 of 4 cilium agents are ready. The operator reports
   2 of 2 replicas ready.

10. Restart the infrastructure that the databases need. These pods came
    up without a CNI during the reboots:

    ```sh
    kubectl --context yornik-sharkshere -n cnpg-system rollout restart deployment
    kubectl --context yornik-sharkshere -n democratic-csi rollout restart deployment,daemonset,statefulset
    kubectl --context yornik-sharkshere -n kube-system rollout restart ds csi-smb-node
    ```

    Expected result: the pods restart and report `Ready`.

11. Resume the CNPG clusters, 1 at a time. After each resume, confirm
    phase `Cluster in healthy state`, 3 instances, and
    `ContinuousArchiving=True`. Then resume the next cluster:

    ```sh
    kubectl --context yornik-sharkshere cnpg hibernate off gitlab-pg -n gitlab
    kubectl --context yornik-sharkshere cnpg hibernate off openproject-pg -n openproject
    kubectl --context yornik-sharkshere cnpg hibernate off shared-pg -n shared-pg
    kubectl --context yornik-sharkshere cnpg hibernate off soiree-pg -n soiree
    ```

12. Restart the remaining workloads. A pod that came up without a CNI
    keeps its broken sandbox:

    ```sh
    kubectl --context yornik-sharkshere rollout restart deployment -A
    kubectl --context yornik-sharkshere rollout restart daemonset -A
    kubectl --context yornik-sharkshere rollout restart statefulset -A
    ```

    NOTE: One pod can still keep a broken sandbox after this step. The
    symptom is a restart loop on one pod IP with exit code 0, while
    fresh pods resolve DNS. Delete that pod. Read the section
    "Hubble Relay does not start after a full restart" and the incident
    `2026-12-17-hubble-relay-stale-sandbox-dns.md`.

13. Run steps 1 to 3 of the check "How to check that the CNI enforces
    NetworkPolicy". All 3 probes must fail as expected.

14. Run step 4 of the check. Every path in the table must work. Record
    the date in the CNI row of `docs/tech/README.md`.

15. Apply the project change from a checkout of this branch. The root
    Application syncs `apps/` only, so the project file needs a manual
    apply. The Application `cilium` cannot sync before the project
    permits `helm.cilium.io`:

    ```sh
    kubectl --context yornik-sharkshere apply --server-side --force-conflicts -k bootstrap/argocd/
    ```

16. Merge the pull request. ArgoCD adopts the release. Confirm the
    Application `cilium` reports `Synced` and `Healthy`.

17. Resume the alerting. Ask Hermes to resume the cluster-health job,
    remove the Alertmanager silence, and end the Uptime Kuma window.

18. Record the window in `docs/incidents/`. Name the file
    `2026-12-16-cilium-migration.md`. List every action that git cannot
    express. Then fix the stale Flannel wording in a follow-up pull
    request: `docs/tech/monitoring.md`, the qBittorrent note in
    `docs/tech/README.md`, `docs/runbooks/go-practice.md`,
    `docs/runbooks/artex.md`, `docs/runbooks/seerr-sonarr.md`,
    `docs/runbooks/shelly-control.md`, and the header comments in
    `manifests/artex`, `manifests/go-practice` and
    `manifests/shelly-control`.

## Omni config patch

Omni owns the patch. Git cannot express it. The patch id is
`500-disable-default-cni`. The patch removes the Flannel management from
the Talos machine config.

NOTE: Apply the patch from a file with the runtime shape. The file has
no `kind:` line.

Patch form A. The machine config holds a `KubeFlannelCNIConfig`
document. The upstream Deploy Cilium guide names this form for Talos
v1.14 and later:

```yaml
metadata:
  type: ConfigPatches.omni.sidero.dev
  id: 500-disable-default-cni
  namespace: default
  labels:
    omni.sidero.dev/cluster: sharkshere
  annotations:
    name: disable-default-cni
    description: Removes the Talos-managed Flannel. Cilium replaces it.
spec:
  data: |
    apiVersion: v1alpha1
    kind: KubeFlannelCNIConfig
    $patch: delete
```

Patch form B. The machine config holds `cluster.network.cni` in the
legacy v1alpha1 shape:

```yaml
metadata:
  type: ConfigPatches.omni.sidero.dev
  id: 500-disable-default-cni
  namespace: default
  labels:
    omni.sidero.dev/cluster: sharkshere
  annotations:
    name: disable-default-cni
    description: Removes the Talos-managed Flannel. Cilium replaces it.
spec:
  data: |
    cluster:
      network:
        cni:
          name: none
```

Apply the chosen form:

```sh
omnictl apply -f disable-default-cni.yaml
```

NOTE: Each omnictl command prints an approval URL. Approve it in the Omni
web interface. A URL from a command that already exited is dead.

## Rollback

WARNING: A rollback gives the artex panel and the go-practice runner the
network access of an ordinary pod. The NetworkPolicy objects have no
effect again. Do not give these workloads untrusted input until Cilium
returns.

1. Hibernate the CNPG clusters. See step 3 of the migration window.

2. Remove the Cilium release. The path depends on the merge:

   - The merge already happened. Set `cni.uninstall: true` in
     `apps/values.yaml` in a small pull request. Wait for the agent
     rollout. Then revert this pull request. ArgoCD prunes the release,
     and the agents remove their CNI config files on shutdown.
   - The window aborted before the merge. Run the commands:

     ```sh
     helm --kube-context yornik-sharkshere upgrade cilium cilium/cilium --version 1.20.5 -n kube-system --reuse-values --set cni.uninstall=true
     helm --kube-context yornik-sharkshere uninstall cilium -n kube-system
     ```

     NOTE: The upgrade sets `cni.uninstall`. The agent removes its CNI
     config file when it shuts down. Run the uninstall right after the
     upgrade.

3. Delete the Omni config patch:

   ```sh
   omnictl delete configpatches 500-disable-default-cni
   ```

   The Flannel config returns to each node.

4. Reboot the nodes, 1 at a time. See step 7 of the migration window.

   NOTE: Both removal paths set `cni.uninstall`, so the agents remove
   their CNI config files on shutdown. If a pod still fails to get an
   address, read the node log with `talosctl dmesg` and look for a
   leftover Cilium CNI config file.

5. Restart the workloads. See step 12 of the migration window.

6. Resume the CNPG clusters, 1 at a time. See step 11 of the migration
   window.

## Known issues

- Pods resolve names through CoreDNS in `kube-system`. The policies in
  `artex` and `go-practice` allow port 53 to `kube-system`. The check
  confirms that DNS works.
- The Cilium connectivity test fails under baseline PodSecurity. The
  test pods request `NET_RAW`. Label the test namespace
  `pod-security.kubernetes.io/enforce=privileged` for the run.
- The upstream guide lists no other issue that affects this cluster.
  GCP load balancers and Gateway API modes do not apply here.
