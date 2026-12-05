# Phone page (`web/mobile/`)

The page a singer opens by scanning the QR code on the karaoke screen. It turns the phone into a
wireless microphone and a remote control. It is the **phone** role of `contracts/README.md`
sections 4 and 5.

- Vite + React + TypeScript. Contracts (types, `HubClient`, `livePosition`) come from
  `contracts/ts` through the `@contracts` alias; nothing from there is copied.
- Served under `/m/` (`base: "/m/"`, build output `web/mobile/dist`). It only ever uses
  same-origin relative URLs: `/api`, `/media`, `/ws`.
- The join link is `…/m/?t=<token>`. The token goes out as the `t` query parameter on the
  WebSocket and as the `X-Karaoke-Token` header on REST calls.
- **The page never plays audio.** There is no `<audio>`, no `AudioContext`, and the peer
  connection has one send-only transceiver. A unit test scans the source for every way a page
  can make sound, and an end-to-end test records the same things in a running browser.

## Development

Two terminals, from `web/mobile/`:

```
npm install
npm run mock      # the contracts' mock hub on http://127.0.0.1:8788
npm run dev       # Vite on http://127.0.0.1:5174, proxying /api, /media and /ws to the mock hub
```

Open `http://localhost:5174/m/?t=dev` (the mock hub accepts any token; `http://localhost:5174/?t=dev`
forwards there). `localhost` is a secure context, so the microphone works without HTTPS.

To have something to connect the microphone to, open the test host in another tab:
`http://localhost:5174/m/tests/host/index.html?reset=1` (see "Host stand-in" below).

To try it from a real phone during development you need HTTPS, which this dev setup does not
provide; use the real server for that. Stop both processes when you are done (ports 8788 and 5174).

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server on 5174 |
| `npm run mock` | Mock hub on 8788 (`uv run --project ../../contracts --extra mock python -m karaoke_contracts.mock_hub --port 8788`) |
| `npm run typecheck` | `tsc` for the app, the unit tests, and the configs + end-to-end tests |
| `npm run build` | Type-check, then build to `dist/` |
| `npm test` | Vitest unit tests (`tests/unit/`) |
| `npm run test:e2e` | Playwright end-to-end tests (`tests/e2e/`). Starts and stops the mock hub and Vite itself |
| `npm run test:e2e:build` | Builds, then smoke-tests the production bundle through `vite preview` (`tests/e2e-build/`) |
| `npm run test:all` | All three |

Environment: `KARAOKE_HUB` (dev proxy target, default `http://127.0.0.1:8788`), `PW_CHANNEL`
(browser for Playwright, default `chrome`), `DEBUG_HUB=1` (show server output during tests).

## Layout

```
src/
  app.ts               composition root: builds everything once, outside React
  hub/session.ts       HubClient wrapper: connection phases, liveness, reconnect
  hub/library.ts       song library and "add a song" jobs
  mic/machine.ts       the microphone state machine (pure)
  mic/controller.ts    runs the machine's effects: getUserMedia, RTCPeerConnection, timers
  mic/sdp.ts           low-delay Opus settings on the answer
  mic/constraints.ts   capture constraints and what the browser really applied
  mic/captureErrors.ts getUserMedia failures, reduced to what a singer can act on
  mic/view.ts          what each state looks like and says
  lib/                 join link + storage, platform detection, REST client, throttle,
                       wake lock, level maths, test hooks, small helpers
  ui/                  screens: AppView (join, whole-screen notices), Shell, MicTab, RemoteTab, SongsTab
tests/
  unit/                Vitest
  e2e/                 Playwright against the dev server
  e2e-build/           Playwright against the production bundle
  host/                host stand-in page used by the end-to-end tests
```

The session, the microphone controller and the library are plain objects created once in
`src/app.ts`. React only renders them. A re-render (or StrictMode's double mount) can therefore
never open a second socket or a second capture.

## Connection to the hub

`Session` wraps one `HubClient` (with `storageKey: "karaoke.mobile.clientId"`, so the same
`clientId` comes back after a reload).

| Phase | Shown as |
|---|---|
| `idle` | name form (skipped when a name is remembered on the device) |
| `connecting` | "Connecting to the karaoke…"; after 5 s without a connection "Cannot reach the karaoke computer" with the Wi-Fi hint and the setup link |
| `open` | the app; a banner when `hostConnected` is false ("The karaoke screen is not open yet") |
| `reconnecting` | the app stays up with a "Connection lost — reconnecting…" banner |
| `replaced` | `CLIENT_REPLACED`: "You are singing from another tab", with a button to take over |
| `expired` | the token is refused (`UNAUTHORIZED`, WebSocket close code 4401, or `401` from `GET /api/health`) |

Beyond what `HubClient` does on its own:

- **Liveness.** A phone back from the background can hold a socket that looks open but is dead.
  The session sends a `time.ping` every 15 s, and at once when the page becomes visible or the
  network comes back; no message within the deadline (2.5 s on wake, 5 s otherwise) forces a reconnect.
- **Forced reconnect** is always `close()` then `connect()`. Calling `HubClient.connect()` while its
  reconnect timer is pending would leave two sockets open.
- **Reachability probe.** After 5 s without a connection, `GET /api/health` with the token tells
  "link no longer accepted" (401) from "cannot reach the computer".

## The microphone state machine

`src/mic/machine.ts` is a pure function `(state, event) → (state, effects)`. `controller.ts`
executes the effects and feeds results back as events. Everything below is unit-tested without
a browser (`tests/unit/machine.test.ts`, `controller.test.ts`) and end to end (`tests/e2e/`).

**Capture.** Tapping "Turn on microphone" calls `getUserMedia` synchronously inside the tap, with
plain constraints (`echoCancellation: false, noiseSuppression: false, autoGainControl: false,
channelCount: 1`, never `exact`). A peer connection is only created once there is a track, so the
capture always comes first and ICE candidates carry the phone's real address. The stream is kept
and reused for every later connection. A new `getUserMedia` call is only ever made after the
previous stream has been stopped (turning the microphone off and on, or "Tap to resume" after
the system ended the capture) — there are never two captures at once. `track.contentHint` is set
to `"music"`. `mic.state.constraints` and the screen show what `track.getSettings()` returned.

**Link phases**

```
            capture ready, hub open, host connected
 idle ───────────────────────────────────────────────▶ settling ──150 ms──▶ offering
   ▲                                                      ▲                    │ answer applied,
   │ host gone / hub closed / microphone off              │                    │ ICE connected
   │                                                      │                    ▼
   │        hangup, hostEpoch change, hub reconnect ──────┤                connected
   │                                                      │                    │ ICE disconnected > 3 s
   │                                                      │                    │ or failed
   │                                 3 restarts used up:  │                    ▼
   │                                 rtc.hangup, then ────┤◀─────────────  recovering
   │                                 connId + 1           │   (iceRestart offers, same connId,
   │                                                      │    waiting 1 s / 2 s / 4 s)
   │                                                      │
   └──────────────────────────────  backoff ──────────────┘
                      (fresh attempts that never connected: 0 / 2 / 4 / 8 / 15 s apart)
```

| Rule | Where it comes from |
|---|---|
| `connId` goes up by one for every new peer connection; `rtc.*` for any other `connId` is ignored | contract |
| ICE `disconnected` for more than 3 s, or `failed` → `rtc.offer` with `iceRestart: true` on the same `connId`, at most three, each given 1 s / 2 s / 4 s to work; then `rtc.hangup { reason: "ice_failed" }` and a fresh connection with `connId + 1` | contract |
| A fresh offer whenever `room.state.hostEpoch` changes, an `rtc.hangup` arrives while the microphone should be on, or the hub connection is re-established | contract |
| The answer is applied with `a=ptime:10` and `usedtx=0;stereo=0` on the Opus line, added if the host did not (idempotent) | contract; the phone makes sure |
| Triggers that arrive together (a host being replaced sends a hangup and then the new room state) collapse into one offer: a 150 ms settle delay precedes every fresh offer | this module |
| A fresh offer that has not connected after 12 s counts as failed: with an answer in hand it goes into the restart ladder, without one it sends `rtc.hangup { reason: "timeout" }` and tries again | this module |
| Fresh attempts that never connect are spaced 0 / 2 / 4 / 8 / 15 s, so a broken host is not hammered | this module |
| `connId` is stored per `clientId` in `localStorage` and continues after a page reload | this module (a host that remembers the last number would otherwise ignore the first offer after a reload) |
| While the hub connection is down nothing can be signalled: a working audio connection is left alone, anything half-built is dropped, and a fresh offer follows when the hub is back | this module |

**`mic.state`** is published on every change, and again after every hub reconnect, host change
and `host_left` hangup (the hub forgets the status in those cases):

| Situation | `status` | `muted` |
|---|---|---|
| Microphone off, or permission prompt still open | `off` | `false` |
| Capture ready, no audio connection yet (connecting, waiting for the host, recovering) | `connecting` | mute button state |
| Audio connection up | `live` | `true` when muted, when hold-to-sing is not held, or when the phone has paused the capture |
| Capture ended by the system, waiting for "Tap to resume" | `connecting` | `true` |

`ROOM_FULL` (for `mic.state` or `rtc.offer`) turns the microphone off, releases the capture,
publishes `off`, and explains that all slots are taken and the remote still works.

**Mute** is `track.enabled`. **Hold to sing** keeps the track disabled except while the button is
held (the choice is remembered on the device); leaving that mode leaves the microphone muted.

**Level meter and delay** come only from the host's `mic.level` — they prove the host hears the
phone. No reading for 3.5 s while live shows a notice. The phone never analyses its own audio.

## Resilience

- **Screen Wake Lock** while the microphone is on, asked for again whenever the page becomes
  visible. Where it is unavailable or refused, a note says to keep the screen on.
- **Coming back to the foreground** (`visibilitychange`, `pageshow` from the back/forward cache):
  the capture track and the peer connection are compared with what the page believes (events
  can be lost in the background), the wake lock is re-requested, the socket is checked for life.
- **Capture ended by the system** → "PAUSED" and **Tap to resume**: a new capture is swapped into
  the existing peer connection with `replaceTrack` (no renegotiation, no reload).
  **Capture muted by the system** (a call) → shown as paused; it resumes by itself on `unmute`.
- **Wi-Fi drop / server restart** → the hub client reconnects with the same `clientId`; a fresh
  offer follows. **Host page reload** → the phone waits ("Waiting for the karaoke screen") and
  re-offers when the new host appears.

## Remote control

- Transport: `playback.command` (`play`, `pause`, `restart`, `next`, `seek` on release of the seek
  bar). The position shown is `livePosition(state, serverNow())`.
- Mixer: `mixer.command` for `stems.instrumental`, `stems.lead`, `stems.backing`, `micMonitor`
  and `mics.<clientId>.gain`. While a slider is dragged, at most one message per 80 ms per
  control; the last value is always sent. The host's published `mixer.state` is what is shown:
  a locally chosen value is displayed for 0.9 s after the last touch, then the host's.
- Queue: `GET /api/tracks`, `queue.command` (`add`, `remove`, `move`).
- Add a song: `POST /api/jobs` with a YouTube link, progress from `job.*`, retry for retryable failures.
- Panic: `mic.panic`. A phone the host has silenced (`mixer.state.mics.<id>.muted`) says so and
  can undo it for itself.

## Test hooks

In a development build, `?debug=<flag>[,<flag>…]` forces a state so it can be reached and
screenshotted. Production builds ignore the parameter (checked by `tests/e2e-build/`). Wherever
possible a flag changes an input (the user agent, the result of the capture call, an incoming
message), so the real code path runs. The table is `DEBUG_FLAGS` in `src/lib/debug.ts`.

| Flag | Forces |
|---|---|
| `no-token` | join link without a token |
| `expired` | join link no longer accepted |
| `unreachable` | the karaoke computer cannot be reached |
| `replaced` | replaced by another tab |
| `insecure` | page is not a secure context |
| `inapp-ios`, `inapp-android` | in-app browser that cannot capture |
| `inapp-soft` | in-app browser that exposes the microphone (warning only) |
| `ios-chrome` | Chrome on an iPhone (steered to Safari) |
| `ios-safari`, `android-chrome` | user agent only, to see that browser's permission steps |
| `unsupported` | browser without microphone support |
| `mic-denied`, `mic-missing`, `mic-busy`, `mic-error` | the capture call fails that way |
| `mic-prompt` | the permission prompt is never answered |
| `room-full` | the hub answers `ROOM_FULL` |
| `track-ended`, `track-muted` | the system ends / mutes the capture 1.2 s after it goes live |
| `level-stale` | incoming `mic.level` is ignored |
| `no-wakelock` | no Screen Wake Lock |
| `host-muted` | this microphone is silenced by the host |

Example: `http://localhost:5174/m/?t=dev&debug=mic-denied,ios-safari`.

In development builds `window.__karaoke` is the app object (session, microphone controller, …).

## Tests

- **Unit** (`npm test`): the state machine, the controller against a fake hub / fake
  `getUserMedia` / fake `RTCPeerConnection`, the session against a fake WebSocket, SDP editing,
  constraints, throttling, token and name handling, platform detection, the hooks, the REST
  client, the wake-lock keeper, and the static no-audio scan.
- **End to end** (`npm run test:e2e`): headless Chrome with
  `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, a 360×740 mobile viewport,
  against the mock hub. `tests/e2e/states.spec.ts` visits every hook and writes a screenshot of each
  state to `test-results/screens/` (regenerated on every run, not committed).
- **No browser is downloaded.** Playwright drives the Chrome installed on this machine
  (`channel: "chrome"`). Use `PW_CHANNEL=msedge` for Edge. `npx playwright install` is not needed.
- Tests run one at a time (`workers: 1`): there is one mock hub and one host at a time.

### Host stand-in

`tests/host/` is a small page that plays the host for the tests: it joins as `host`, answers
every offer, attaches the remote stream to a muted `<audio>` and to Web Audio (that is the host's
job, not the phone's), measures the level, sends `mic.level`, applies `playback.command` /
`mixer.command` / `mic.panic` and publishes the result. Tests drive it through `window.host`.
URL switches: `answer=0`, `restarts=0`, `levels=0`, `lowdelay=0`, `reset=1`. It is served only by
the dev server and is not part of `dist/`.

### What the tests cannot do

On one machine the audio path between two tabs cannot be interrupted, so "the connection is
lost" is produced by the host stand-in dropping its end silently, and "the Wi-Fi is gone" by
failing the phone's WebSocket in a Playwright route. The recovery logic is the same; the cause is simulated.

## What could only be assumed for iOS (no iPhone was available)

Everything was run in desktop Chrome 158 (headless, mobile emulation). Nothing below has been
seen on an iPhone; each item says what the code does about it.

| Assumption | What the code does |
|---|---|
| A second `getUserMedia` call can mute the first track | Never calls it while a capture is live; a new call only follows `stop()` of the old stream |
| Safari honours only the echo-cancellation switch, and `getSettings()` may not report noise suppression or automatic gain | Shows "not reported" for missing values; on the wire (the contract wants booleans) a missing value follows echo cancellation |
| Capture stops or is muted when the phone locks, the page is backgrounded, or a call comes in — sometimes without delivering `ended` / `mute` | Wake lock; `mute` / `unmute` / `ended` handlers; a health check on `visibilitychange` and `pageshow`; "Tap to resume" |
| `getUserMedia` must be called directly from a tap | The call is made synchronously inside the click handler (no `await` before it) |
| Safari applies `a=ptime:10` from the answer and sends about 100 packets per second | Verified in Chrome only (100.0 packets/s). Check on a phone in Phase 2 |
| Candidates carry the real LAN address once capture permission is granted, so `.local` names are not needed | Capture always precedes the peer connection (verified in Chrome: no `.local` candidates) |
| The Screen Wake Lock exists (iOS 16.4+) and is dropped when the page is hidden | Feature-detected; re-requested on return; a note when it is missing or refused |
| WebSockets to a server whose certificate is not trusted fail even if the page itself loaded | When REST answers but the socket will not open, the "cannot reach" screen points to the setup page |
| In-app browsers (Instagram, Facebook, …) often cannot capture | Detected by user agent; blocked with "Open this page in Safari" when the API is missing, a warning when it is present |
| Other iPhone browsers (Chrome, Firefox, Edge) can capture but Safari is the supported one | A non-blocking "works best in Safari" note |
| The permission steps ("AA" button → Website Settings → Microphone) match current Safari | Written from memory of the menus; adjust the wording in `src/lib/platform.ts` if they differ |
| `track.contentHint` may not exist | Set only when the property is present |
| Older iOS lacks `aspect-ratio`, `:has()`, `color-mix()` | Not relied on; the build targets ES2020 |
| Touch dragging on the sliders and the hold-to-sing button | Pointer events with `touch-action` set; tested with mouse-type pointer events only |

Android Chrome on a real phone is equally unverified; fewer surprises are expected there because
the test browser is the same engine.

## Notes on the contracts

Recorded in the handoff reports (`handoffs/D-*.json`) as change requests; none blocks this module.

- `MicConstraints` wants three booleans; a browser may not report all three.
- `connId` continuing across reloads, and the exact reading of "1 s / 2 s / 4 s apart".
- What the host does with `play` when nothing is loaded and `next` with an empty queue.
- `HubClient`: no close code exposed; `connect()` during a pending reconnect opens a second socket.
