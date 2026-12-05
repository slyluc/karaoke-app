# Karaoke player (host page)

The page that runs on the PC and is shown on the TV: the song library, the karaoke screen
with word-by-word lyrics, the stem mixer, and the mixing of phone microphones received over
WebRTC. In the words of `contracts/README.md` it is the **host**: it owns playback and mixer
state, answers the phones' WebRTC offers, and is the only thing that makes sound.

Vite + React + TypeScript. Everything shared with the other modules (types, the hub client,
the timing maths) is imported from `contracts/ts` through the `@contracts` alias; nothing
from there is copied.

## Running it

Needs Node 22, and `uv` for the mock backend. From `web/player/`:

```
npm install          # once
npm run mock         # terminal 1: the mock hub (REST + WebSocket + fixture songs) on port 8787
npm run dev          # terminal 2: the page on http://127.0.0.1:5173
```

Open `http://127.0.0.1:5173`, press **Start** (browsers keep audio locked until a click),
then **Sing** on "Demo song (synthetic)".

The app only ever uses same-origin relative URLs (`/api`, `/media`, `/ws`). In development
Vite proxies those three to the mock hub; set `KARAOKE_BACKEND` to point the proxy somewhere
else (for example the real server). In production the server hosts the built app at `/`.

To try a microphone without a phone, open
`http://127.0.0.1:5173/tests/phone-standin/index.html?name=Ada` in a second tab. It is the
minimal phone the tests use (dev server only, never part of the build). In that tab's
console `__phone.useTone(1830, 0.3)` sends a steady whistle (the feedback guard will catch
it) and `__phone.useVoice(330, 0.3)` a sung-note stand-in.

To see each job outcome, paste a link containing `fail-download`, `fail-oom`, `fallback`,
`hang` or `crash` into "Add a song".

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server on 127.0.0.1:5173 (strict port) |
| `npm run mock` | Mock hub on 8787 (`uv run --project ../../contracts --extra mock ...`) |
| `npm run build` | Type-check (`tsc --noEmit`) and build to `dist/` (`base: "/"`) |
| `npm test` | Vitest: the pure logic |
| `npm run test:e2e` | Playwright against the mock hub. Starts and stops the mock hub and Vite itself |
| `npm run test:build` | Build, then a Playwright smoke test against `vite preview` (what the server will host) |
| `npm run typecheck` | `tsc --noEmit` only |

The Playwright suite uses the installed Google Chrome (`channel: "chrome"`), so it downloads
no browser; `PW_CHANNEL=msedge` switches to Edge. It runs headless with Chrome's fake
microphone and `--mute-audio`: the audio graph runs and is measured, but the machine stays
silent. The hub allows one host, so the suite runs in one worker. Screenshots of the main
screens for a design review: `SCREENSHOTS=1 npx playwright test visual` (written to
`test-results/screens/`).

## How the code is organised

```
src/
  app/        the controller and one module per feature (framework-free)
  audio/      the audio engine, the microphone bus, and the pure audio logic
  rtc/        SDP munging and connId bookkeeping (pure)
  lyrics/     what the karaoke screen shows at a given time (pure)
  library/    job-list bookkeeping (pure)
  api/        REST client
  lib/        store, formatting, plain-language wording, QR helper
  ui/         React components (render the store, call the controller)
  styles/     design tokens and CSS
tests/
  unit/           Vitest
  e2e/            Playwright specs and helpers
  phone-standin/  the minimal phone page used by the WebRTC tests
```

**One controller, React on the outside.** `app/controller.ts` owns the `HubClient`
(role host), the `AudioEngine`, the `MicBus` and the feature modules (`libraryFeature`,
`playbackFeature`, `mixerFeature`, `micFeature`, `guardFeature`, `queueFeature`,
`remoteFeature`). They write to one small store (`lib/store.ts`); components read slices of
it with `useApp(selector)`. Values that change every frame (song position, level meters)
never go through the store: components read them from the engine inside
`requestAnimationFrame` and write a CSS variable.

**One code path per action.** The on-screen faders and a phone's `mixer.command` both end in
`mixer.set(path, value)`; the transport buttons and `playback.command` both end in the
methods of `playbackFeature`. The host publishes `playback.state` on every change and once a
second while playing, and `mixer.state` on every change.

**Pure logic is separate and unit-tested**: `audio/transport.ts`, `audio/mixerState.ts`,
`audio/howl.ts`, `audio/guardPolicy.ts`, `audio/fft.ts`, `lyrics/view.ts`, `rtc/sdp.ts`,
`rtc/connBook.ts`, `library/jobs.ts`, and the noise gate's `GateCore`.

## The audio engine

Framework-free (`src/audio/`). React only calls it.

```
 stem source ─▶ stem gain ─┐
 stem source ─▶ stem gain ─┼─▶ music bus ─▶ master gain ─▶ limiter ─▶ speakers
 stem source ─▶ stem gain ─┘                    ▲
                                                │ monitor
 phone stream ─▶ high-pass 100 Hz ─▶ noise gate ─▶ gain / mute ─┬─▶ dry ──────────┐
   └▶ meter tap                                                 └─▶ reverb send ─▶ reverb
                                                                                  ▼
        mic sum ─▶ 6 notch slots ─▶ (howl detector tap) ─▶ limiter ─▶ voice volume
                ─▶ feedback duck ─▶ monitor gain (0 when micMonitor is false) ─┘
```

- **One `AudioContext`** with `latencyHint: "interactive"` (`createAudioContext()` in
  `engine.ts`). It is created when the page loads, suspended, so stems can be decoded and
  microphones attached early; the Start overlay resumes it from a click. It runs at the
  output device's own sample rate unless that is above 48 kHz, in which case it is pinned to
  48 kHz (some sound cards are set to 192 kHz, where a four-minute song would decode to over
  a gigabyte).
- **Loading**: `engine.load(track)` fetches each FLAC stem, `decodeAudioData`s it, and
  releases the previous track's buffers first.
- **Sample-synchronous stems**: `play()` creates one `AudioBufferSourceNode` per stem and
  starts them all with the same `when` (60 ms ahead) and the same offset. Pause and seek stop
  the nodes and create new ones at the new offset.
- **Position = the audio clock** (`audio/transport.ts`). Three positions are kept apart:
  *rendered* (the sample being produced now), *heard* (rendered minus
  `outputLatency`, falling back to `baseLatency`), and *published*
  (`{ positionSec, atServerMs }`, from which a phone's `livePosition()` reproduces the heard
  position). The lyrics and the published state use the heard position.
- **Gains never step**: every change is a short `setTargetAtTime` ramp (`rampTo`).
- **Limiters** are `DynamicsCompressorNode`s with a hard knee and a high ratio. Chrome adds
  make-up gain to that node on its own; `createLimiter()` follows each one with a trim that
  takes the boost back out, so "below the threshold" really means unity gain.
- **Microphones** (`audio/micBus.ts`): each remote stream is attached to a muted `<audio>`
  element (Chrome otherwise delivers silence to Web Audio) and to its own chain. The noise
  gate is an `AudioWorklet` (`audio/worklets/mic-gate.js`, no added delay); if worklets are
  unavailable the microphones run ungated. Meters tap the input, before gate, gain and
  monitor, so they keep moving when a microphone is muted or the monitor is off.
- **Feedback guard**: `app/guardFeature.ts` feeds the microphone mix to `audio/howl.ts`
  every 50 ms. One narrow, dominant peak that stays on one frequency without fading for
  300 ms is a howl; `audio/guardPolicy.ts` answers with a notch filter at that frequency, or
  by turning the voices down 6 dB at a time when a notch is not enough or the six slots are
  used up. The bus limiter and a conservative default voice volume (0.6) are the static
  layers underneath. Panic (`mic.panic` or the button) mutes every microphone.
- **Inspection for tests**: `engine.debug()`, `micBus.debug()` and `mics.debug()` return
  gains, levels and connection state; `window.__karaoke.controller` is the handle the
  Playwright tests use.

## WebRTC (host = answerer)

`app/micFeature.ts`, following `contracts/README.md` section 5:

- `rtc.offer` creates an `RTCPeerConnection` with the `iceServers` from `hello` (empty).
  The answer that is sent carries `a=ptime:10` and `usedtx=0;stereo=0` on the Opus `fmtp`
  line (`rtc/sdp.ts`). `jitterBufferTarget` is left unset.
- `rtc/connBook.ts` applies the `connId` rules: stale messages are ignored, an offer on the
  current `connId` renegotiates the same connection (ICE restart), a higher one replaces it,
  `connId: null` means everything with that peer.
- Connections are torn down on `rtc.hangup`, when the phone leaves `room.state`, and when
  the hub connection drops.
- Every phone gets `mic.level` five times a second: rms, peak, clipping, and `latencyMs`
  from `getStats()` (`jitterBufferDelay / jitterBufferEmittedCount`, over the last interval).

## After a reload

The hub replays the last `playback.state` and `mixer.state` right after `hello`. On the first
connection of a freshly loaded page the controller restores the mixer, puts the song back on
stage at its position, **paused**, and publishes fresh states. Phones notice the new host
(`hostEpoch` changed) and offer their microphones again; each strip returns with the settings
it had. Later reconnections of the same page never restore: its own state is the truth then.

## Keys

`Space` play / pause · `←` `→` 5 s back / forward · `N` next song · `[` `]` lyrics earlier /
later · `M` mixer · `L` songs / stage · `Q` join codes · `F` full screen.

## Left for a later phase

Scoring (`pitch.frames` in, `score.update` / `score.final` out) and the lyric editor are not
built. The places they would attach to exist: `playbackFeature` knows the heard position for
any server time, `micFeature` owns the per-phone state, and the stage has a free corner.
