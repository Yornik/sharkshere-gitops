# A host migration by rsync broke the Hermes auxiliary services

**Date:** 2026-12-05
**Component:** Hermes host (netcup), `~/.hermes` runtime state, Matrix platform, cluster-health cron
**Severity:** no cluster outage. The cluster-health cron failed for about 40 minutes. Matrix messages from the operator went unanswered for about 40 minutes.

## Effect

The operator moved the Hermes host to a new netcup image. The move copied `/home/ubuntu` with `rsync` and renamed it to `/home/yornik`. After the first reboot three things degraded:

1. The `sharkshere-cluster-health` cron job failed every run with `FileNotFoundError: 'kubectl'`.
2. Two Python virtual environments under `~/.hermes/installs/` contained dangling interpreter symlinks and stale `pyvenv.cfg` entries.
3. The Matrix platform stopped answering messages. Outbound messages worked, inbound messages failed decryption with no visible error at INFO level.

## Cause

The migration script rewrote `/home/ubuntu` paths in systemd units, `~/.hermes/bin`, `~/.hermes/scripts` and `~/.hermes/cron/jobs.json`. It did not touch three other places:

- `~/.hermes/installs/*/environments/*/venv/pyvenv.cfg` and the `venv/bin/python*` symlinks. The gateway itself ran from a different, healthy venv, so the damage stayed invisible.
- The apt package set. The old image installed `kubectl` from the `pkgs.k8s.io` repository. The new image lost the repository and the binary.
- The Matrix login mode. The bot used `MATRIX_ACCESS_TOKEN` for device `LJD5yBMZRH`. A raw token login does not upload one-time keys, so Element could not open an olm session to the bot. Element therefore withheld the megolm session keys. Every inbound event failed with `no session with given ID`. Element showed "Encrypted by an unknown or deleted device" because its device cache went stale after the move.

The Matrix device keys on the homeserver were correct and cross-signed the whole time. The failure was the key exchange, not the keys. The same failure is recorded in hermes-agent issue #6174.

NOTE: The megolm decrypt failures log at WARNING level. The on-duty operator filtered them out during triage and read only INFO lines. The adapter has a DEBUG line `callback fired` that proves the message handler runs. Debug logging turned the guesswork into facts in one restart.

## Correction

1. Install `kubectl` again. Add the `pkgs.k8s.io` stable v1.33 repository and install the package. The cluster stayed healthy during the gap.

2. Repair the venvs. Rewrite `pyvenv.cfg`, recreate the `bin/python*` symlinks, and patch the shebangs in both `installs/*/venv` trees. Verify with `import olm, mautrix, aiohttp`.

3. Switch the Matrix login to password. Comment out `MATRIX_ACCESS_TOKEN` in `~/.hermes/.env` and keep `MATRIX_PASSWORD`. Restart the gateway. The adapter logs in with a new device, resets the local olm account, uploads device keys, uploads 50 one-time keys, and cross-signs the device with the recovery key. Element then re-shares megolm keys to the new device. A test message decrypted at 21:51 UTC and the bot replied.

The old access token stays as a comment in `.env` for rollback.

## Prevention

- After a host move, run the path rewrite over the whole `$HOME`, not only known config paths. Include `installs/`, `tools/`, `platforms/` and `cache/`.
- Run `find ~ -type l ! -exec test -e {} \; -print` after the move. Fix every dangling symlink before the first reboot.
- Reinstall system packages from the Ansible roles. Do not assume apt state survives the image.
- Run `hermes doctor` after the first gateway start. Read every warning.
- Send a test message on each messaging platform before the move counts as done.
- If Matrix messages do not decrypt, set `logging.level: DEBUG` once, look for `callback fired` and `Failed to decrypt`, then set the level back to INFO.

CAUTION: Do not verify Matrix device keys only against the local crypto store. Query the homeserver with `keys/query` and compare the fingerprints. The local store can be stale while the server state is correct.

## Evidence

- `hermes cron runs b7cecc592ec5` shows the cluster-health job failing with `FileNotFoundError: 'kubectl'` from 21:11 UTC, and succeeding again after the reinstall.
- `find ~/.hermes/installs -name pyvenv.cfg` showed `home = /home/ubuntu/...`; `venv/bin/python` resolved to a missing path.
- Element screenshots show "Encrypted by an unknown or deleted device" for the bot's messages.
- The gateway DEBUG log at 21:39 UTC shows `Failed to decrypt ... no session with given ID wrqmTAxCiaVRokMHo6mimyQFhmhpQyzewKyry9Qi5/s` for every inbound event.
- The gateway DEBUG log at 21:50 UTC shows the password login, the new device `tF44tEbjn4`, `Uploading 50 one-time keys`, and the cross-signing upload.
- The gateway DEBUG log at 21:51 UTC shows `callback fired` for `@yorde:finfra.party` followed by the bot's reply event.
