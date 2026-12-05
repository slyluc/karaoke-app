# Agent D — Phone page (`web/mobile/`)

Read `docs/briefs/COMMON.md` first. Your letter is **D**.

## Goal

The page a singer opens by scanning a QR code: it turns the phone into a wireless microphone and a remote control. It is the **phone** role in `contracts/README.md` sections 4 and 5. It must work in Safari on iPhone and Chrome on Android, at 360 px width, one-handed, in a dim room.

Stack: Vite + React + TypeScript in `web/mobile/`. Import contracts through the `@contracts` alias (see `contracts/README.md`, "Using the contracts"); use `HubClient` and `livePosition` from there.

## Development setup

- Backend stand-in: `uv run --project contracts --extra mock python -m karaoke_contracts.mock_hub --port 8788` (start it when you need it, stop it when you are done).
- Vite dev server on 5174 with a proxy for `/api`, `/media` and `/ws` to the mock hub, so the app always uses same-origin relative URLs. In production the server hosts the built app under `/m/` (so `base: "/m/"`, build output `web/mobile/dist`).
- The join link is `…/m/?t=<token>`. Send the token as the `t` query parameter on the WebSocket and as the `X-Karaoke-Token` header on REST calls. The mock hub accepts any token.
- `localhost` counts as a secure context, so the microphone works in development without HTTPS.

## What to build

**Join**

- Read the token from the URL, ask for a name (remembered on the device), connect with `HubClient` using a `storageKey` so the same `clientId` is reused after a reload.
- Clear states for: connecting, reconnecting, "the karaoke screen is not open yet" (`hostConnected: false`), and replaced by another tab (`CLIENT_REPLACED`).
- If the page is not a secure context (plain HTTP on a LAN address), explain that the microphone needs the secure link and point to the setup page (`setupUrl` is `http://<same host>:8080/setup`).

**Microphone** (you are the offerer)

- One big "Turn on microphone" button: the request must come from a tap.
- Call `getUserMedia` **once**, and **before** creating the `RTCPeerConnection` (so ICE candidates carry the phone's real address). A second call can mute the first track on iOS, so keep and reuse the stream.
- Constraints as plain values, not `exact`: `{ echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }`. Report what `track.getSettings()` actually returned in `mic.state.constraints` (Safari honours only the echo-cancellation switch) and show the real values, not the requested ones. Set `track.contentHint = "music"`.
- Offer with `connId` starting at 1; trickle ICE; apply the host's answer. Ignore `rtc.*` with a stale `connId`.
- Recovery exactly as the contract says: ICE `disconnected` for more than 3 s or `failed` → re-offer with `iceRestart: true` up to three times (1 s / 2 s / 4 s), then `rtc.hangup` and a fresh connection with `connId + 1`. Re-offer whenever `room.state.hostEpoch` changes or an `rtc.hangup` arrives while the microphone should be on.
- Publish `mic.state` on every change: `connecting`, `live`, `off`, plus `muted`. `ROOM_FULL` → explain that all microphone slots are taken and that the remote still works.
- Mute button (large, obvious state) using `track.enabled`, and a "hold to talk" option.
- Level meter driven by `mic.level` from the host — it proves the host hears the phone — and the delay figure the host reports. If no `mic.level` arrives for a few seconds while `live`, say so.
- Plain-language handling of: permission denied (with per-browser steps to re-allow), no microphone, in-app browsers that cannot capture (ask to open in Safari or Chrome; on iPhone steer to Safari), and the track ending or being muted by the system (a phone call, another app).
- **The page must never play audio** (no `<audio>` output, no `AudioContext` destination output), so the phone cannot echo.

**Remote control**

- Transport from `playback.state` / `playback.command`: play, pause, restart, next, and a seek bar that follows `livePosition(state, hub.serverNow())`.
- Mixer from `mixer.state` / `mixer.command`: sliders for instrumental, lead and backing, the "hear our voices" switch (`micMonitor`), this phone's own microphone level. Send while dragging at a sensible rate and reflect the host's published state, since the host is the authority.
- Queue from `queue.state` / `queue.command`: browse the library (`GET /api/tracks`), add, remove, reorder.
- Add a song by pasting a YouTube link (`POST /api/jobs`), with progress from `job.*`.
- A panic button that sends `mic.panic`.
- Show the other singers from `room.state` (name, colour, microphone status).

**Resilience**

- Screen Wake Lock while the microphone is on; request it again whenever the page becomes visible.
- On `visibilitychange`, track `mute`/`ended`, and WebSocket reconnect: detect a dead capture or connection, show "Tap to resume", and recover without a page reload wherever the browser allows.
- Survive Wi-Fi dropping and returning, and the host page reloading.

Pitch detection, the lyric teleprompter and scores are a later phase: leave room for them, do not build them now.

## Design

Phone-first, dark, large touch targets, thumb reach. The microphone state (off / connecting / live / muted) must be readable at a glance from arm's length. Each singer has a colour from `hello`; use it. Make it look deliberately designed, not like a default template.

## Testing

- Vitest for the pure logic: the connection state machine (offers, `connId`, restart back-off, epoch changes, hangups), message throttling, token and name handling.
- Headless end-to-end tests with Playwright (Chromium with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, a 360×740 viewport) against the mock hub: join; turn the microphone on; a minimal **host stand-in page** under `web/mobile/tests/` joins as host and answers, and the connection reaches `connected`; `mic.state` goes `connecting` → `live`; mute works; remote commands arrive at the host stand-in; published host state is reflected in the UI; a new host connection (epoch change) triggers a fresh offer; a fifth microphone gets the `ROOM_FULL` message.
- Give every error state a test hook (for example a URL parameter in development builds) so each can be reached and screenshotted.

## Milestones

- [ ] **D1** — app shell, join flow, connection states.
- [ ] **D2** — microphone capture and the WebRTC offerer with recovery.
- [ ] **D3** — live microphone UI: meter, mute, hold-to-talk, real constraint values.
- [ ] **D4** — remote control: transport, mixer, queue, add song, panic.
- [ ] **D5** — resilience: wake lock, backgrounding, interruptions, network drops, host reloads.

## Done when

- `npm run build` succeeds with no TypeScript errors; `npm test` (Vitest) and the Playwright suite pass, and you ran them.
- Every flow above works against the mock hub with the fake microphone, and every error state is reachable through its hook.
- The layout holds at 360 px width with no horizontal scrolling.
- The page contains no audio output path.
- `web/mobile/README.md` explains the dev setup, the scripts, the connection state machine, and which behaviours could only be assumed for iOS because no real iPhone was available.
