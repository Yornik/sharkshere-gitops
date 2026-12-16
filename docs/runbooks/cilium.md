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
| [`../incidents/README.md`](../incidents/README.md) | You record an action that git cannot express. |

## Current state

- The chart source is `helm.cilium.io`. The entry `cilium` in
  `apps/values.yaml` holds the values. Renovate bumps the pin and opens
  one pull request per bump.
- IPAM mode is `kubernetes`. Each Node object carries its own `/24` pod
  range (`10.244.x.0/24`). No Cilium IP pool exists.
- kube-proxy stays. Cilium kube-proxy replacement is a later change. Make
  it on its own pull request.
- Hubble Relay runs in `kube-system`. Port-forward the Service
  `hubble-relay` and run `hubble observe`.
- Omni, not this repository, owns the config patch
  `500-disable-default-cni`. See the section "Omni config patch".

## What enforcement changes

WARNING: Cilium enforces every NetworkPolicy object in the cluster. No CNI
enforced them before 2026-12-16. The objects in `argocd` come from
upstream charts. The objects in `artex`, `go-practice`,
`go-practice-runner` and `shelly-control` were written by hand. When a
service cannot reach a service after the migration, read these objects
first.

## How to check that the CNI enforces NetworkPolicy

1. List the DaemonSets in all namespaces:

   ```sh
   kubectl --context yornik-sharkshere get daemonsets -A
   ```

2. Call the runner from a pod in another namespace:

   ```sh
   kubectl --context yornik-sharkshere -n default run np-test --rm -it --restart=Never --image=alpine:3.24 -- \
     wget -qO- -T 5 http://runner.go-practice-runner.svc.cluster.local:8081/healthz
   ```

3. Call the runner from a pod inside the `artex` namespace:

   ```sh
   kubectl --context yornik-sharkshere -n artex run np-test --rm -it --restart=Never --image=alpine:3.24 -- \
     wget -qO- -T 5 http://runner.go-practice-runner.svc.cluster.local:8081/healthz
   ```

4. Record the result in `docs/tech/README.md`.

Expected result: step 1 shows `cilium` and no `kube-flannel`. Step 2 gets
no answer within 5 seconds. Step 3 gets no answer within 5 seconds. If a
step gets an answer, the CNI does not enforce the objects. Read
[`go-practice.md`](go-practice.md) for the full procedure.

## Migration window

The window replaces the CNI. Two facts drive the order. First, a CNI swap
recreates every pod, so the databases must close first. Second, Cilium
must run before Flannel leaves.

WARNING: The window interrupts every service in the cluster. Public
domains stay down for the full window. Plan for about 1 hour.

1. Pause the cluster-health job.

   NOTE: Hermes runs the job. Pause and resume it through Hermes. The
   window exceeds the 60-minute alert gate of the job.

2. Hibernate each CNPG cluster:

   ```sh
   kubectl --context yornik-sharkshere cnpg hibernate on gitlab-pg -n gitlab
   kubectl --context yornik-sharkshere cnpg hibernate on openproject-pg -n openproject
   kubectl --context yornik-sharkshere cnpg hibernate on shared-pg -n shared-pg
   kubectl --context yornik-sharkshere cnpg hibernate on soiree-pg -n soiree
   ```

   The operator drains each cluster for about 5 minutes. Do not retry when
   the plugin reports the requested state. Confirm that each namespace
   holds 0 cluster pods before the next step.

3. Merge the pull request. ArgoCD syncs the Application `cilium` within
   seconds.

   ```sh
   kubectl --context yornik-sharkshere -n kube-system get ds cilium
   kubectl --context yornik-sharkshere -n kube-system get deploy cilium-operator
   ```

   Expected result: 4 of 4 cilium agents are ready. The operator reports
   2 of 2 replicas ready.

4. Apply the Omni config patch. See the section "Omni config patch". Omni
   reboots one node at a time. Control plane nodes go first. Omni waits
   for etcd health between nodes. Expect about 5 minutes per node.

5. Confirm that no Flannel DaemonSet remains:

   ```sh
   kubectl --context yornik-sharkshere -n kube-system get ds
   ```

   If `kube-flannel` still lists, delete it by hand and record the action
   in `docs/incidents/`:

   ```sh
   kubectl --context yornik-sharkshere -n kube-system delete ds kube-flannel
   ```

6. Confirm that every workload pod started inside the window. A pod that
   predates the window still uses a Flannel interface.

   ```sh
   kubectl --context yornik-sharkshere get pods -A \
     -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,STARTED:.status.startTime
   ```

   Restart the deployment of each stale pod.

7. Run the check "How to check that the CNI enforces NetworkPolicy".
   Record the date in the CNI row of `docs/tech/README.md`.

8. Resume each CNPG cluster:

   ```sh
   kubectl --context yornik-sharkshere cnpg hibernate off gitlab-pg -n gitlab
   kubectl --context yornik-sharkshere cnpg hibernate off openproject-pg -n openproject
   kubectl --context yornik-sharkshere cnpg hibernate off shared-pg -n shared-pg
   kubectl --context yornik-sharkshere cnpg hibernate off soiree-pg -n soiree
   ```

   Confirm phase `Cluster in healthy state` and 3 instances per cluster.
   The next backup reopens the WAL archive.

9. Resume the cluster-health job.

10. Record the window in `docs/incidents/`. Name the file
    `2026-12-16-cilium-migration.md`. List every action that git cannot
    express.

Expected result: 4 nodes run Cilium agents. No Flannel object remains.
Both probe pods get no answer. All 4 CNPG clusters report healthy.

## Omni config patch

Omni owns the patch. Git cannot express it. The patch id is
`500-disable-default-cni`. The patch deletes the Talos document
`KubeFlannelCNIConfig`, so Talos stops managing Flannel.

Apply it from a file. The file uses the runtime shape. It has no `kind:`
line:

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

```sh
omnictl apply -f disable-default-cni.yaml
```

NOTE: Each omnictl command prints an approval URL. Approve it in the Omni
web interface. A URL from a command that already exited is dead.

## Rollback

1. Delete the Omni config patch:

   ```sh
   omnictl delete configpatches 500-disable-default-cni
   ```

   The Flannel config returns to each node. Omni reboots the nodes one at
   a time to apply it.

2. Revert the pull request. ArgoCD prunes Cilium.

3. Restart the workloads. Each pod must take a Flannel interface again.

CAUTION: A rollback makes every NetworkPolicy object decorative again. The
artex panel and the go-practice runner lose their fence. Do not run them
with untrusted input until Cilium returns.

## Known issues

- The Cilium connectivity test fails under baseline PodSecurity. The test
  pods request `NET_RAW`. Label the test namespace
  `pod-security.kubernetes.io/enforce=privileged` for the run.
- The upstream guide lists no issue that affects this cluster. GCP load
  balancers and Gateway API modes do not apply here.
