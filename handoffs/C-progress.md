# Agent C progress

Last updated: 2026-12-05 (all six milestones complete and reported)

## Milestones
- [x] C1 — app shell, hub wiring, library, add-song flow with job progress and errors (report: handoffs/C-C1.json)
- [x] C2 — audio engine and mixer (report: handoffs/C-C2.json)
- [x] C3 — karaoke screen: lyric renderer, countdown, break indicator, offset control (report: handoffs/C-C3.json)
- [x] C4 — microphone ingestion and meters (report: handoffs/C-C4.json)
- [x] C5 — feedback guard and panic mute (report: handoffs/C-C5.json)
- [x] C6 — queue, join overlay, remote commands, reload recovery (report: handoffs/C-C6.json)

## Current step
Nothing in progress. Everything in docs/briefs/C-player.md is built and verified against the mock hub. No server or other process of this agent is running; ports 8787 and 5173 are free.

## Done (final state)
- Last full run on the final code: `npm run build` (95 modules, no TypeScript errors), `npm test` (113 passed), `npm run test:e2e` (39 passed, 4 screenshot-only tests skipped), `npm run test:build` (1 passed)
- `web/player/README.md` explains the dev setup, the scripts and the structure of the audio engine

## Next
- Nothing for Phase 1. For Phase 2 / 3 see `nextSteps` in handoffs/C-C6.json (real server, real phones and speakers, C7 lyric editor and scoring).
- Not verified anywhere: how it sounds, real phones, the real server (see `unverified` in each report).

## Notes for whoever continues
- Run everything from `web/player/`: `npm run build`, `npm test`, `npm run test:e2e` (Playwright starts/stops the mock hub on 8787 and Vite on 5173 itself; nothing else needs starting).
- No Playwright browser download: `playwright.config.ts` uses the system Chrome (`channel: "chrome"`). `--mute-audio` keeps the machine silent while the audio graph still runs.
- Only ONE host may be connected to the hub, so Playwright runs with `workers: 1`. Tests clean the mock's state before and after each test (`tests/e2e/support/fixtures.ts`).
- The mock hub validates payloads strictly: `atServerMs`, `connId`, `lyricsRevision`, `offsetMs` must be integers; unknown fields are rejected.
- Use 127.0.0.1 (not localhost) for the proxy target and the test base URL.
- Screenshots for a design review: `SCREENSHOTS=1 npx playwright test visual` writes PNGs to `web/player/test-results/screens/`.
- Architecture: `src/app/controller.ts` composes feature modules (`libraryFeature.ts`, more to come) that share `Core` (`store`, `hub`, `api`, `notify`). Pure logic lives outside `app/` and is unit-tested. UI state comes from the store through `useApp(selector)`; high-rate values (position, meters) are read from the engine in requestAnimationFrame, never through the store.
- Versions pinned on purpose: Vite 7, Vitest 4, TypeScript 5.9 (same major as contracts), React 19.
- This PC's default audio device runs at 192 kHz. `createAudioContext()` in `src/audio/engine.ts` caps the context at 48 kHz (see C-C2.json knownIssues). Anything that uses analyser windows must size them with `fftSizeFor(sampleRate)`.
- Feature lifecycle is `start()` / `dispose()`; `playback.stop()` is the transport action (take the song off the stage).
- The hub replays cached playback.state / mixer.state right after `hello`, then sends `queue.state`. `controller.ts` collects them in `replay` and calls `onJoined(replay)` at that `queue.state`; C6 adds the restore there (it only republishes for now).
- e2e helpers: `openPlayer(page)` presses Start; an auto fixture resets the host (stop + default mixer) and the mock backend after every test. `window.__karaoke.controller` is the test handle (`controller.engine.debug()` for audio state).
- WebRTC tests: `tests/e2e/support/phone.ts` (`openPhone`, `waitForMicConnected`, `hostPeak`). The stand-in page is `/tests/phone-standin/index.html?name=X` (dev server only, never in the build). `window.__phone.useTone(hz, gain)` swaps the fake microphone for a steady tone so levels can be asserted.
- `npm run test:build` builds and runs `tests/e2e/build.spec.ts` against `vite preview` (PW_TARGET=build). The normal e2e run ignores that file.
- Chrome's DynamicsCompressorNode adds make-up gain by itself; always create limiters with `createLimiter()` (engine.ts), which trims it back out.
- Patching files from Bash: a heredoc containing Python triple quotes plus apostrophes broke once; write patch scripts to the scratchpad with the Write tool (or a quoted heredoc to a .py file) and run them.
