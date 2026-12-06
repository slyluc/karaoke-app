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
- **The page never plays audio.** There is no `<audio>`, and the peer connection has one
  send-only transceiver. Web Audio is used in exactly one file, only to *listen* to the captured
  microphone for pitch detection: nothing is connected to the speakers (see "Pitch detection").
  A unit test scans the source for every way a page can make sound and pins that one audio
  graph connection by connection; an end-to-end test records the same things in a running browser.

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
  pitch/yin.ts         the pitch detector (YIN), pure
  pitch/framer.ts      samples in, 20 ms frames out in batches of ten, with their capture time (pure)
  pitch/worklet.ts     the AudioWorkletProcessor around the framer (its own file in the bundle)
  pitch/engine.ts      THE ONLY FILE THAT TOUCHES WEB AUDIO: context, source node, worklet node
  pitch/sender.ts      when frames are wanted, and the `pitch.frames` message
  hub/nowPlaying.ts    the loaded track with its lyrics; refetch on a new lyrics revision
  hub/scores.ts        this singer's score and the last song's results (pure reducers + store)
  lib/lyricView.ts     what the lyric display shows at a moment (pure)
  lib/                 join link + storage, platform detection, REST client, throttle,
                       wake lock, level maths, test hooks, small helpers
  ui/                  screens: AppView (join, whole-screen notices), Shell, MicTab, RemoteTab, SongsTab;
                       SongPanel (lyrics, score strip, results) at the top of MicTab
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
| Capture ready, audio connection given up on for now (see "Score-only") | `score_only` | mute button state |
| Audio connection up | `live` | `true` when muted, when hold-to-sing is not held, or when the phone has paused the capture |
| Capture ended by the system, waiting for "Tap to resume" | `connecting` | `true` |

`ROOM_FULL` (for `mic.state` or `rtc.offer`) turns the microphone off, releases the capture,
publishes `off`, and explains that all slots are taken and the remote still works.

**Mute** is `track.enabled`. **Hold to sing** keeps the track disabled except while the button is
held (the choice is remembered on the device); leaving that mode leaves the microphone muted.

**Level meter and delay** come only from the host's `mic.level` — they prove the host hears the
phone. No reading for 3.5 s while live shows a notice. (In score-only there is no host meter;
the phone then shows the level its own pitch detection measures.)

`mic.state.constraints` carries exactly what `track.getSettings()` reported: a setting the browser
did not report is sent as `null` (contracts v1.1.0) and shown as "not reported".

## Pitch detection (D6)

Scores must not depend on the audio connection, so the phone measures its own singing and sends
numbers: `pitch.frames`, five messages a second, ten contiguous 20 ms frames each
(`contracts/README.md` section 6).

```
capture stream (the one the microphone already holds; never a second getUserMedia)
   └─▶ MediaStreamAudioSourceNode ─▶ AudioWorkletNode "karaoke-pitch"  (numberOfOutputs: 0)
                                        │ port: batches of 10 frames
                                        ▼
                                   PitchSender ─▶ hub: pitch.frames { startServerMs, hopMs: 20, f0[], rms[] }
```

- **No sound, by construction.** The worklet node has no outputs, so there is nothing to connect
  onwards and nothing reaches the destination. Browsers call such a node anyway (verified in
  Chrome 158). One guarded exception: if the context runs but the worklet has sent nothing for
  2.5 s, the node is rebuilt with one output tied to the destination through a `GainNode` whose
  gain is exactly 0; the processor never writes to its output, so that path is silence twice
  over. It has never triggered in Chrome and exists for browsers that could not be tried
  (Safari). `?debug=pitch-stall` forces it.
- **The one connection to the audio output, and why it stays.** That fallback (`anchor()` in
  `src/pitch/engine.ts`) is the only place in the whole page where anything is connected to an
  `AudioDestinationNode`. It was kept on purpose (owner's decision, D7): it engages only in a
  browser that will not run a worklet node without outputs, it is silent (gain exactly 0, and the
  processor never writes to its output), and without it such a browser would get no scores at
  all. The static scan (`tests/unit/no-audio-output.test.ts`) pins it to that one file, that one
  `.destination` and that one gain of 0; the running-page test (`tests/e2e/noaudio.spec.ts`)
  requires that nothing reaches the destination in the normal path. Apart from it the page never
  produces sound. To remove it, delete `anchor()` and the watchdog branch: that browser then
  reports "stalled" and simply gets no scores.
- **Detector** (`yin.ts`): YIN with the first-dip rule and parabolic interpolation on the raw
  difference function, 80–1000 Hz (searched 75–1070 Hz), on a signal thinned to about 16 kHz.
  A frame is 40 ms of sound, stepped by 20 ms; its time is the middle of that span.
- **Too quiet is unvoiced**: below an rms of 0.01 (−40 dBFS) `f0` is 0 and the detector is not
  even run. `rms` is always sent, so the host can apply its own gate. The value is a guess that
  needs real phones in a real room (the speakers are also in the microphone).
- **Timestamps**: the worklet reads the wall clock with every block and keeps the earliest
  "clock minus elapsed audio" (`SampleClock`), which is immune to the audio thread working in
  bursts. The page adds the hub's clock offset and subtracts the capture delay: the input
  latency the browser reports for the track (`getSettings().latency`), or 20 ms when it reports
  none, plus 10 ms.
- **When frames are sent** (`framesWanted` in `sender.ts`): microphone on and delivering, not
  muted (mute button, hold-to-sing not held, or paused by the phone), a song `playing`, hub open,
  host connected. The state of the audio connection does not matter.
- **Battery**: the `AudioContext` is created when a capture is accepted and closed when it is
  released. It is suspended whenever frames are not wanted, so with no song playing (or while
  muted) nothing runs. While running, the work is on the audio thread; the main thread handles
  five small messages a second.
- **A browser that wants a tap** before it starts audio processing: after 1.5 s the microphone tab
  shows "Tap to start scoring", and any tap on the page starts it.

Measured on this PC (see `handoffs/D-D6.json`): worst error 0.88 cents for pure tones from 80 to
1000 Hz; 2–10 ms of CPU per second of audio.

## Score-only (D6)

When the audio connection cannot be made, the phone still scores. The machine sets `scoreOnly` when

- an offer gets no answer within its 12 s, or
- a restart ladder is used up (a connection that never found a route, or one that dropped and
  could not be restored), or
- three quick refusals in a row (a hangup or a failed negotiation before ever connecting).

It then publishes `mic.state { status: "score_only" }`, shows **SCORES** with "The room cannot hear
this phone, but you still score" and a card that says what that means, and keeps sending
`pitch.frames`. Attempts to get the audio connection continue in the background with the same
back-off as before (0 / 2 / 4 / 8 / 15 s between attempts, each with the next `connId`), and
"Try to connect again now" skips the wait. The first connection that works makes it `live` again.
A new hub connection or a new host page (`hostEpoch`) starts the ladder from the top.

## Lyrics and scores (D7)

The microphone tab shows the song at the top, above the microphone (and above the cards of a
browser that cannot use a microphone, so every phone can sing along). While a song shows, the
microphone disc shrinks to make room (`.mic[data-song]`).

- **Which song** (`hub/nowPlaying.ts`): the track in `playback.state.trackId` (unless `idle`) is
  fetched with `GET /api/tracks/{id}`. It is fetched again, once per announcement, when
  `playback.state.lyricsRevision` is newer than the revision held, and when the server sends
  `tracks.changed { reason: "updated" }` for it. A failed fetch is retried when the hub
  connection reopens; lyrics already shown stay on screen while a newer revision is fetched or
  if that fetch fails.
- **Where we are** (`lib/lyricView.ts`, pure): the lyric clock is
  `livePosition(playback, hub.serverNow()) - lyrics.offsetMs / 1000`, then `locateLyric` from
  the contracts. Phases: `singing` (the line with its words lighting up, the next line
  underneath), `waiting` (a short gap: the coming line is shown dimmed, ready), `break` (a gap
  between lines longer than 4 s, or any wait longer than 4 s: "Music — your next line in N s",
  counting down until the line starts), `done` (after the last line).
- **Smooth on a phone** (`ui/SongPanel.tsx`): while playing, one `requestAnimationFrame` loop
  reads the clock. React re-renders only when the word, the line or the countdown changes;
  the fill inside the current word is one CSS variable (`--p`, 0..1) written to one element
  per frame and drawn with a background-clip text gradient. Nothing runs while paused, ended or
  with no song. Measured headless on the PC over 2 s of singing: no DOM nodes created or
  removed, 24 attribute changes, one style write per frame (`lyrics.spec.ts`, last test).
- **Follows** track changes, seeks and pauses (every `playback.state` restarts the loop from the
  new position), and revision changes.
- **No lyrics**: "This song has no lyrics to show. Sing it the way you know it!". Lyrics that
  cannot be loaded: "They are on the karaoke screen."
- **Scores** (`hub/scores.ts`): only what the host publishes. `score.update` for this phone's
  `clientId` and the loaded song gives a small strip under the lyrics: running total, a word for
  the last line ("Perfect!", "Great!", "Nice", "Keep going", "Next one!" — never a telling-off),
  its points and share on pitch, and "N in a row" from a streak of 2. `score.final` shows the
  results card with everyone's rank, this singer highlighted ("You came 2nd with 1,630 points",
  or "How it went" for a phone that did not sing); it replaces the finished song's card, stays
  when the host goes idle, closes with its × and goes when a song starts playing. A singer on the
  Remote or Songs tab gets a toast pointing to the results.
- **Nothing about scores** when scoring is off (the host sends nothing) or the song has no
  reference melody (`track.pitch` is null): updates and results for such a song are ignored.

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
| `score-only` | the host's answers are ignored, so the audio connection can never be made |
| `pitch-blocked` | audio processing does not start without a tap |
| `pitch-stall` | the first pitch worklet node is never started, so the silent fallback takes over |
| `no-pitch` | this browser cannot run the pitch worklet |

Example: `http://localhost:5174/m/?t=dev&debug=mic-denied,ios-safari`.

In development builds `window.__karaoke` is the app object (session, microphone controller, …).

## Tests

- **Unit** (`npm test`): the state machine, the controller against a fake hub / fake
  `getUserMedia` / fake `RTCPeerConnection`, the session against a fake WebSocket, SDP editing,
  constraints, throttling, token and name handling, platform detection, the hooks, the REST
  client, the wake-lock keeper, and the static no-audio scan. Since D6 also: the pitch detector
  and framer on synthetic signals (`pitch.test.ts`), the engine against a fake audio context and
  the sender (`pitch-engine.test.ts`), and the score-only rules (`scoreonly.test.ts`). Since D7:
  the lyric view, the now-playing fetches and the score reducers (`lyrics-scores.test.ts`).
- **End to end** (`npm run test:e2e`): headless Chrome with
  `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, a 360×740 mobile viewport,
  against the mock hub. `tests/e2e/states.spec.ts` visits every hook and writes a screenshot of each
  state to `test-results/screens/` (regenerated on every run, not committed).
- `tests/e2e/pitch.spec.ts` checks `pitch.frames` with the fake microphone's 400 Hz beep;
  `tests/e2e/pitch-accuracy.spec.ts` starts its own browser whose fake microphone plays a
  generated file of sung-like notes (written to `node_modules/.cache/karaoke-e2e/`).
- `tests/e2e/lyrics.spec.ts` (D7): lyrics follow playback, seeks, pauses, the break and the end;
  a track change to a song with no lyrics and no reference; a revision change on a phone that
  never sees `tracks.changed` (it edits the mock hub's lyrics with `PUT /api/tracks/{id}/lyrics`
  and puts them back afterwards: the mock hub keeps edits for the whole run); `lyrics.offsetMs`;
  `score.update` / `score.final` sent by the host stand-in; phones without a microphone.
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
| Safari honours only the echo-cancellation switch, and `getSettings()` may not report noise suppression or automatic gain | Shows "not reported" for missing values and sends `null` for them on the wire |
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

| (D6) A worklet node with no outputs, not connected to the destination, is still called by Safari | Required by the Web Audio rendering rules and true in Chrome. If Safari does not, the watchdog switches to the silent fallback after 2.5 s (a gain of 0 into the destination). Neither path has run on an iPhone |
| (D6) An `AudioContext` may start without a tap while the page is capturing | `resume()` is called when frames are first wanted; if the context is not running 1.5 s later the page asks for a tap ("Tap to start scoring") and any tap unlocks it |
| (D6) Creating, suspending or resuming an `AudioContext` while capturing can change the audio session (route, buffer size) and may be audible as a glitch in the microphone sound | The context is created once per capture, right when the microphone comes on, never before `getUserMedia`; it is suspended and resumed with the song. Whether that disturbs the capture on iOS is unknown |
| (D6) A call or Siri moves the context to `interrupted` | `statechange` is watched; `resume()` is retried at once, when the page becomes visible, and on a tap |
| (D6) `Date.now()` is available and millisecond-accurate inside the worklet | Used for frame times. A coarser clock would only add jitter (the earliest reading wins) |
| (D6) `getSettings().latency` is missing on Safari | 20 ms is assumed. The host searches a window around the frame times |
| (D7) A mid-range phone keeps up with one `requestAnimationFrame` loop and a gradient-clipped word | Re-renders only on word/line changes; one style write per frame; no work while paused. Not measured on a phone |
| (D7) `background-clip: text` with a gradient works on iOS Safari | `-webkit-background-clip: text` is set too (Safari needs the prefix on older versions). Seen in Chrome only |
| (D6) Detection threshold: singing into the phone is louder than rms 0.01, the room's music is not | A guess; `rms` is sent with every frame so the host can gate differently |

Android Chrome on a real phone is equally unverified; fewer surprises are expected there because
the test browser is the same engine. Not measured on any phone: the CPU cost of detection
(2–10 ms per second of audio on the development PC), battery and heat.

## Notes on the contracts

Recorded in the handoff reports (`handoffs/D-*.json`) as change requests; none blocks this module.

- `MicConstraints` wants three booleans; a browser may not report all three. (Resolved in v1.1.0: `null` is sent.)
- `connId` continuing across reloads, and the exact reading of "1 s / 2 s / 4 s apart".
- What the host does with `play` when nothing is loaded and `next` with an empty queue.
- `HubClient`: no close code exposed; `connect()` during a pending reconnect opens a second socket.
