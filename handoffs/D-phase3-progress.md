# Agent D progress — Phase 3

Last updated: 2026-12-06 (session 1, D6 code written, tests being completed)

Worktree: `.claude/worktrees/phase3-mobile`, branch `phase3-mobile`. Everything below is relative to it.

## Milestones
- [x] D6 — pitch detection and the score-only fallback (report: handoffs/D-D6.json)
- [ ] D7 — lyrics and scores on the phone  <- IN PROGRESS

## Current step
D6: adding the remaining end-to-end tests (state screenshots, accuracy with a sung-notes file as fake microphone,
production-bundle check), then the full suites, README, `handoffs/D-D6.json`, commit.

## Done so far in this milestone
- Baseline before any change: `npm test` 169 passed; `npm run build` ok.
- `src/pitch/yin.ts` (YIN detector), `src/pitch/framer.ts` (DC blocker, decimation to ~16 kHz, 20 ms hop, 40 ms span,
  level gate 0.01, batches of 10, `SampleClock`), `src/pitch/worklet.ts` + `protocol.ts` (AudioWorkletProcessor),
  `src/pitch/engine.ts` (the only Web Audio file: source -> worklet node with 0 outputs; suspend when idle; close when the
  microphone is off; tap-to-start when blocked; silent anchor fallback when the worklet is never called),
  `src/pitch/sender.ts` (when frames are wanted; `pitch.frames` with server time).
- `src/mic/machine.ts`: `scoreOnly` flag, `mic.state { status: "score_only" }`; `view.ts`: kinds `score-only`,
  `score-only-muted`; `MicTab.tsx`: score-only card, own level meter, "Tap to start scoring"; CSS.
- `src/mic/constraints.ts`: `toWireConstraints` passes `null` through (contracts v1.1.0).
- `src/mic/controller.ts`: `stream` store (the capture stream, for the engine); debug hook `score-only` drops answers.
- Debug flags added: `score-only`, `pitch-blocked`, `pitch-stall`, `no-pitch`.
- Unit tests: 281 pass (was 169): `pitch.test.ts` (55), `pitch-engine.test.ts` (29), `scoreonly.test.ts` (21),
  `no-audio-output.test.ts` rewritten (22), `constraints.test.ts` updated.
- E2E so far: `pitch.spec.ts` 5 passed, `noaudio.spec.ts` 2 passed (run on their own, not yet the whole suite).
- Measured: detector worst error 0.88 cents over 80–1000 Hz (48 k and 44.1 k); CPU on this PC 2–10 ms per second of audio.
- Checked in headless Chrome 158: a worklet node with `numberOfOutputs: 0` and nothing connected to the destination IS
  called; fake microphone beep is detected at 400.1–400.4 Hz; batches are produced every 200 ms on the audio thread.
- `npm run build` ok: `dist/assets/worklet-*.js` 5.45 kB, main JS 323 kB / 99 kB gzip.

## Next
1. `tests/e2e/states.spec.ts`: screenshots 60–64 for score-only, score-only muted, tap-to-start, no pitch support, and a
   use of every new flag (the spec checks that every flag in `DEBUG_FLAGS` is exercised there).
2. `tests/e2e/pitch-accuracy.spec.ts`: Chrome flag `--use-file-for-fake-audio-capture` with a generated WAV of sung-like
   notes (file-level `test.use({ launchOptions })`; WAV written under `node_modules/.cache/`).
3. `tests/e2e-build/build.spec.ts`: frames flow from the production bundle (worklet chunk loads under /m/assets/).
4. Run everything: `npm test`, `npm run test:e2e`, `npm run test:e2e:build`. README section. `handoffs/D-D6.json`. Commit.
5. D7: `src/hub/nowPlaying.ts` (track fetch, refetch on `lyricsRevision`), teleprompter on the mic tab, scores store + strip +
   results card, tests, screenshots, README, `handoffs/D-D7.json`, commit.

## Notes for whoever continues
- The Bash tool's heredocs fail when the body has both kinds of quotes or backticks. For multi-edit scripts: write a
  Python file to the scratchpad with the Write tool and run it, or use the Edit tool.
- Design decisions (D6), all explained in `src/pitch/engine.ts`:
  - Nothing is ever connected to the destination in the normal path. The no-audio tests now pin the graph instead of
    banning `AudioContext`: static scan (`tests/unit/no-audio-output.test.ts`) and running page (`tests/e2e/noaudio.spec.ts`).
  - The fallback (gain of 0 to the destination) only runs when the context is running and no batch arrived for 2.5 s.
    It never triggers in Chrome; test hook `pitch-stall` forces it.
  - The AudioContext is created when the capture is accepted (not before `getUserMedia`), so there is one audio-session
    change at microphone-on, none per song. Suspended whenever frames are not wanted; closed when the capture goes.
  - Frames are sent whenever capture is ready + not muted + song playing + hub open + host connected, whatever the state
    of the audio connection.
  - Score-only is entered when an offer is never answered (12 s), when a restart ladder is used up, or after 3 quick
    refusals in a row. Background attempts keep the Phase 1 back-off (0/2/4/8/15 s), so no contract timing changed.
- Timestamps: the worklet reads `Date.now()` per block and keeps the earliest "clock − elapsed audio" (`SampleClock`);
  the page adds the hub clock offset and subtracts `getSettings().latency` (or 20 ms) + 10 ms.
- This desktop's audio context runs at 192 kHz (decimation 13); phones are 48 k or 44.1 k (decimation 3).
- Everything in `handoffs/D-progress.md` (Phase 1 notes) still applies.
