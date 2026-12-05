# Agent C — Host player (`web/player/`)

Read `docs/briefs/COMMON.md` first. Your letter is **C**.

## Goal

The page that runs on the PC and is shown on the TV: song library, the karaoke screen with word-by-word lyrics, the stem mixer, and the audio mixing of phone microphones received over WebRTC. It is the **host** in `contracts/README.md` sections 4 and 5, and it owns playback and mixer state.

Stack: Vite + React + TypeScript in `web/player/`. Import contracts through the `@contracts` alias (see `contracts/README.md`, "Using the contracts"); use `HubClient`, `livePosition` and `locateLyric` from there rather than rewriting them.

## Development setup

- Backend stand-in: `uv run --project contracts --extra mock python -m karaoke_contracts.mock_hub --port 8787` (start it when you need it, stop it when you are done).
- Vite dev server on 5173 with a proxy for `/api`, `/media` and `/ws` to the mock hub, so the app always uses same-origin relative URLs. In production the server hosts the built app at `/` (so `base: "/"`, build output `web/player/dist`).
- Fixtures: `trk_demo00000001` (three stems, 7 timed lines, a click in the lead stem at every word start, backing voice on lines 3, 4, 6, 7, instrumental break 15.5–22 s) and `trk_demo00000002` (no lyrics, no backing stem, no pitch).
- The mock hub's `POST /api/jobs` fakes processing; put `fail-download`, `fail-oom`, `fallback`, `hang` or `crash` in the URL to see each outcome.

## What to build

**Audio engine** (a framework-free TypeScript module; React only drives it)

- One `AudioContext({ latencyHint: "interactive" })`, created or resumed from a user gesture ("Start" overlay) because browsers block audio otherwise.
- Load a track's FLAC stems with `fetch` + `decodeAudioData`, then start every stem's `AudioBufferSourceNode` at the **same** `when` so they are sample-synchronous. Pause/seek = stop and recreate the nodes at the new offset. Release the previous track's buffers.
- Graph: each stem → gain → music bus → master gain → limiter (`DynamicsCompressorNode` tuned as a limiter) → destination. Smooth gain changes with short ramps (no zipper noise).
- Position = audio clock; the position you publish and render is the one being **heard** (subtract `outputLatency`/`baseLatency`).
- Missing `backing` stem: the mixer hides or disables that slider.
- Default mix: instrumental 1.0, lead 0.0, backing 1.0.

**Karaoke screen**

- Current line large and centred with a per-word wipe driven by `locateLyric`; the next line dimmer below. Driven by `requestAnimationFrame` reading the audio clock, with `lyrics.offsetMs` applied and a control to nudge it (saved through `PUT /api/tracks/{id}/lyrics`).
- A countdown (dots or a bar) before a line that follows more than about 4 s of silence, an instrumental-break indicator, title/artist, elapsed and total time.
- Tracks with `lyrics.status` `none` play with a "no lyrics" note; `needs_review` shows a small badge.
- It is read from across a room on a TV: high contrast, big type, calm motion. Make it look deliberately designed, not like a default template.

**Library and jobs**

- List from `GET /api/tracks`; refresh on `tracks.changed`.
- "Add song": YouTube link or file upload, optional pasted lyrics, language, the opt-in LRCLIB switch (off by default). Live progress from `job.progress` (stage name + overall bar), clear plain-language errors from `job.failed`, with retry and cancel.
- Delete a track (with confirmation).

**Microphones** (you are the answerer)

- On `rtc.offer`: create an `RTCPeerConnection` with the `iceServers` from `hello` (empty), answer, and add `a=ptime:10` plus `usedtx=0;stereo=0` on the Opus `fmtp` line to the answer you send. Honour `connId` (ignore stale messages; an offer with `iceRestart` on the current `connId` renegotiates the same connection). Tear down on `rtc.hangup` and when the phone leaves `room.state`.
- Attach each remote stream to a muted `<audio>` element **and** to Web Audio (a Chrome quirk otherwise leaves it silent). Leave `jitterBufferTarget` unset.
- Per-microphone chain: source → high-pass (~100 Hz) → noise gate → gain → dry/reverb split → microphone bus → monitor gain → master. `micMonitor: false` sets the monitor gain to zero while meters keep working.
- Send `mic.level` to each phone about 5 times a second: rms, peak, clipping, and `latencyMs` from `getStats()` (`jitterBufferDelay / jitterBufferEmittedCount`). Show the same meters and the measured delay on screen.
- **Feedback guard**: limiter on the microphone bus, conservative default monitor level, and a howl detector (a narrow spectral peak that stays put for a few hundred milliseconds) that drops in a notch filter at that frequency or ducks the monitor, with a visible notice. `mic.panic` from any phone, and a button on screen, mute every microphone at once.

**State, queue and remotes**

- Publish `playback.state` on every change and once per second while playing; publish `mixer.state` on every change. Apply `playback.command` and `mixer.command` from phones through the same code paths as the on-screen controls.
- After a reload: restore the mixer and the track and position (paused) from the cached states the hub replays, then publish a fresh `playback.state`.
- Queue: show `queue.state`, add from the library with `queue.command`, and on "next" or song end remove item 0 and load it.
- Join overlay: QR codes and links from `GET /api/session`, plus the list of connected phones from `room.state` with their microphone status.

Scoring and the lyric editor are a later phase: leave room for them, do not build them now.

## Testing

- Vitest for the pure logic: transport maths, lyric clock and offset, mixer state reducer, `mixer.command` path handling, SDP munging, `connId` bookkeeping, the howl detector on synthetic signals.
- Headless end-to-end tests with Playwright (Chromium, launched with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream --autoplay-policy=no-user-gesture-required`) against the mock hub: the library loads; the demo track plays and the position advances; moving a stem slider changes that stem's gain; the highlighted word at a few sampled times matches the fixture's timings; a job runs to completion and a failing one shows its error.
- A WebRTC test: a minimal phone stand-in page under `web/player/tests/` that joins the mock hub as a phone, captures the fake microphone and offers. Assert the player answers, the connection reaches `connected`, a level above silence is measured, `mic.level` reaches the phone, and `micMonitor: false` silences the monitor path while the meter still moves.

## Milestones

- [ ] **C1** — app shell, hub client wiring, library, add-song flow with live job progress and errors.
- [ ] **C2** — audio engine and mixer.
- [ ] **C3** — karaoke screen: lyric renderer, countdown, break indicator, offset control.
- [ ] **C4** — microphone ingestion and meters.
- [ ] **C5** — feedback guard and panic mute.
- [ ] **C6** — queue, join overlay, remote commands, reload recovery.

## Done when

- `npm run build` succeeds with no TypeScript errors; `npm test` (Vitest) and the Playwright suite pass, and you ran them.
- The demo track plays with three stems in sync and each slider affects only its stem.
- Word highlights line up with the fixture timings (the clicks in the lead stem land on the word starts).
- The two-page WebRTC test passes, including the monitor toggle.
- `web/player/README.md` explains the dev setup, the scripts and the structure of the audio engine.
