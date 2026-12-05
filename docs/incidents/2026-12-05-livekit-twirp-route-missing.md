# MatrixRTC calls fail with "Unable to create room on SFU"

**Date:** 2026-12-05
**Component:** `livekit` (IngressRoute `livekit`, `lk-jwt-service`)
**Severity:** low. Calls were new and had no users yet. The first test calls failed

## Effect

Every call on `finfra.party` stayed on "Connecting". Element X on Android showed `OPEN_ID_ERROR` with `MatrixError: [500] Unable to create room on SFU (https://rtc.finfra.party/sfu/get)`.

The `/rtc/transports` answer was correct and the SFU was healthy. The failure came after the client got its transport list.

## Cause

`lk-jwt-service` creates the room on the SFU before it returns a token. It does this with the admin API (Twirp, path `/twirp/`). It reaches the API on `LIVEKIT_URL`, which is the public address `https://rtc.finfra.party`.

The IngressRoute sent only `/rtc` to the SFU. The first version of the file said that the admin API was not routed on purpose, because a closed route is cheaper than a token check. That reason was wrong: the service itself needs the route. The request to `/twirp/` reached no router, so Traefik answered 404, and `lk-jwt-service` turned that into the 500 for the client.

Nothing could catch this before a call. The `/healthz` check passes, `/rtc` answers, and the token path answers 401 for a bad token. Only a full call reaches the room creation.

## Correction

[`manifests/livekit/ingressroute.yaml`](../../manifests/livekit/ingressroute.yaml) routes `PathPrefix(`/twirp/`)` to the SFU, next to `/rtc`. The trailing slash keeps the prefix narrow. The SFU checks a signed token on every admin call, so the route is not open.

The correction merged in #786. A call between 2 accounts connected after it: both joined the room and published audio and video.

## Prevention

- The runbook step "Start a call between 2 accounts" is the only check that covers room creation. Do not skip it, and do not call the deploy finished at `/healthz`.
- The runbook lists the symptom under known limits: `/sfu/get` answers 500 and the call stays on "Connecting" when `/twirp/` is not routed.
- When a service calls its own public address, list that path in the route. The comment in the IngressRoute now says this.
- A desktop client can keep a stale state after the fix. Quit the app for real, not only to the tray, before you decide that the call still fails. The client also caches the transport list for 1 day.

## Evidence

- Element X error screen: `[500] Unable to create room on SFU (https://rtc.finfra.party/sfu/get)`.
- SFU log: no `CreateRoom` request before the fix. After the fix, the Android account joined room `KH7dmLM8...` and published an audio track and 2 video tracks.
- SFU log, desktop device `228ZuuenL0`: `starting RTC session` and `participant active` with the selected pair `udp4 host 78.47.240.158:7882`, so media connectivity from the home network worked. The log shows no published track for that device in the window, which fits a client that kept its earlier state.
