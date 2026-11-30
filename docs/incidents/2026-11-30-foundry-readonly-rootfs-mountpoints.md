# 2026-11-30: the foundry pod could not start on its read-only rootfs

Date: 2026-11-30
Component: manifests/foundry Deployment, first rollout
Severity: the new app was down at its first deploy. No data was at risk: no container ever ran.

## Effect

The foundry pod crash-looped from its first start. The log held zero
bytes: runc failed at container init, before the entrypoint ran, so
the restart count was the only signal. `https://cavecafe.party` served
its certificate with no application behind it, because Traefik and the
IngressRoute were live before the pod.

## Cause

The container ran with `readOnlyRootFilesystem: true`. The felddy image
ships `/run/secrets` - the Docker-secrets convention its config file
uses - but not `/run/secrets/kubernetes.io`. The rootfs refused the
mkdir that the projected service-account token needs:

```text
runc create failed: unable to start container process: error during
container init: error mounting kube-api-access-tnvrh to rootfs at
"/var/run/secrets/kubernetes.io/serviceaccount": make mountpoint
"/run/secrets/kubernetes.io": create next directory component failed:
Read-only file system (os error 30)
```

`kubectl get pod -o jsonpath lastState.terminated` showed exit code
128, reason `StartError`, with that message. The same wall waited one
mount later: `/secrets-s3` does not exist in the image either, and a
read-only rootfs blocks the runtime from creating any mountpoint the
image does not ship.

## Correction

The foundry pod talks to no Kubernetes API, so the token mount is
removed: `automountServiceAccountToken: false`. The s3 config moves to
`/data/secrets-s3`, inside the image VOLUME `/data`, which is writable.
`FOUNDRY_AWS_CONFIG` and the `CREDS` path in backup.js follow the
mount. The backup tar excludes `./secrets-s3`, so the tarball holds no
S3 credentials.

## Prevention

A mountPath on a read-only rootfs must already exist in the image. No
CI check sees an image's filesystem, so the first rollout is the first
evidence - the same class as the tuwunel image-baked env var and the
distroless shell. When a new pod crash-loops with an empty log, read
`lastState.terminated` first: the message names the mount that broke.
The paths after the correction, checked against the image: `/data`
(image VOLUME), `/run/secrets` (shipped by the image),
`/data/secrets-s3` (inside `/data`), `/home/node/resources` (shipped by
the image), `/tmp`.

## Evidence

- `kubectl -n foundry describe pod`, 2026-11-30: the runc error above,
  4 times in the first minute, then BackOff.
- `kubectl -n foundry get pod -o jsonpath lastState.terminated`:
  exit code 128, reason `StartError`.
- The image config of `ghcr.io/felddy/foundryvtt:14.370.1`, read from
  ghcr on 2026-11-29: `User: node`, `WorkingDir: /home/node`,
  `Cmd: resources/app/main.mjs --port=30000 --headless --noupdate
  --dataPath=/data`, Dockerfile `VOLUME ["/data"]`.
- The successful first boot after the correction is the acceptance
  check of the fix pull request.
