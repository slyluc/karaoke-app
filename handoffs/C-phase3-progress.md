# Agent C progress (Phase 3)

Last updated: 2026-12-06 13:50 (resumed; C7 done, C8 in progress)

Worktree: `.claude/worktrees/phase3-player`, branch `phase3-player`. All work happens here; the main checkout is never touched.

## Milestones
- [x] C7 — lyric editor  (report `handoffs/C-C7.json`)
- [ ] C8 — scoring on the host  <- IN PROGRESS

## Current step
C8. Written but not yet wired/tested: `src/scoring/score.ts`, `src/scoring/clock.ts`, `tests/unit/scoring.test.ts` (18 pass), `src/app/scoreFeature.ts`, `src/ui/stage/Scoring.tsx`, `src/styles/scoring.css`, `tests/e2e/scoring.spec.ts`, README scoring section. Tracked-file edits (transport hook in playbackFeature, delayUpNext in queueFeature) are in `git stash` "c8-wip-tracked" if not yet popped; wiring patches for state/controller/App/MicChips/main/fixtures/phone stand-in were prepared as scripts in the session scratchpad (re-derive from the design below if lost).

C7 wrap-up evidence (2026-12-06): build ok, npm test 164 passed (incl. 18 new scoring tests), full e2e 57 passed / 6 skipped (4.8 min) with C8 tracked edits stashed, test:build passed after allowing the expected /api/tv 404 in build.spec.ts.

## Done so far in this milestone
- Baseline before any change: `npm ci`, `npm test` (113 passed), `npm run build` (ok).
- 2026-12-06 00:24: merged `main` into `phase3-player` at the orchestrator's request (merge commit `9b5dbb7`, no conflicts). It brought the owner's TV feature: commits `f235803` and `dac5003` (`src/ui/TvControl.tsx`, changes in `controller.ts`, `micFeature.ts`, `micBus.ts`, `messages.ts`, `App.tsx`, `StartOverlay.tsx`). After the merge: `npm test` 113 passed, `npm run build` ok.
- `src/editor/doc.ts` (pure operations: text, split, join, add, delete, nudge line/word, tap by line/word incl. key release, repair, validate, confidence grades, plain words for a 422) and `src/editor/history.ts` (undo/redo with merged steps). `tests/unit/editor.test.ts`: 33 tests, incl. a property test (400 seeds x 40 random operations, every result checked against the track rules with zero slack) and a repair-of-garbage test. Checked by mutation: removing `makeRoom` from one operation makes it fail.
- `src/app/editorFeature.ts` (open/close, selection, text and timing operations, listening through the playback feature, loop, tap-along, save with 409/422 handling, re-align as a job, remote-change detection). Hooks added: `playback.settleOffset()`, `playback.adoptTrack()`, `queue.holdAutoAdvance()`, `api.realign()`, `api.getJob()`.
- UI: `src/ui/editor/` (`EditorScreen`, `LineList`, `EditorSide`, `useEditorKeys`), `src/styles/editor.css`, new icons, `LyricStage` takes optional `lines`/`offsetMs`/`preview`. Ways in: pencil + invitation badge on library rows, pencil + invitation + `E` key on the stage.
- `tests/e2e/editor.spec.ts`: 18 tests, all pass (`npx playwright test editor`: 18 passed, 2.0 min). e2e cleanup now restores the fixture lyrics and closes the editor (`tests/e2e/support/fixtures.ts`).
- Screenshots for a design look: `SCREENSHOTS=1 npx playwright test visual -g "lyric editor"` -> `test-results/screens/editor*.png`.

## Next
1. C7 wrap-up: re-run `npm run build`, `npm test`, `npm run test:e2e`, `npm run test:build`; write `handoffs/C-C7.json` (follow `handoffs/TEMPLATE.json`); commit.
2. C8 (nothing written yet). Design decided:
   - `src/scoring/score.ts`, pure: each singer's contour on a 10 ms grid in song position; per line, compare where the reference (`pitch.json`, own `hopMs`) is voiced inside the line window (line times shifted by `lyrics.offsetMs`); octave-agnostic distance; tolerance setting (default 1 semitone); best constant lag searched over +-150 ms in 25 ms steps per line; quiet/unvoiced = miss; a singer is scored from the position of their first frame after the last (re)start; lines with no data from a singer are skipped. `points = round(linePct * 1000)`, `total` = sum over lines (a re-sung line replaces its earlier result), `streak` = consecutive lines >= 0.6. Final: ranks by total, ties share a rank, `accuracyPct` = hits / scorable.
   - `src/app/scoreFeature.ts`: fetch the reference when a track with `pitch` is on stage; map frames with `engine.publishPoint(hub.serverNow())` minus the latency setting; drop frames captured before the last transport change and while not playing; ignore everything while the lyric editor is open; finalize a line about 0.6 s after its end; `score.final` about 0.7 s after `ended`. Needs a transport hook on `PlaybackFeature` (play / seek / pause / stop / ended) and a way for `QueueFeature` to wait for the results card before announcing "up next".
   - Settings (on/off, tolerance, latency) in localStorage, shown in the mixer sheet; when off nothing is published.
   - Stage: score next to each mic chip (also for score-only phones, which have no mixer strip), results card at the end before "up next", a plain note when the song has no `pitch`.
   - Tests: `tests/unit/scoring.test.ts` (perfect, octave down, semitone off, 100 ms late, silent), `tests/e2e/scoring.spec.ts`; the phone stand-in (`tests/phone-standin/main.ts`) needs to record `score.update` / `score.final` and a helper that sends `pitch.frames` built from the fixture's `pitch.json` following `playback.state`.
3. README section on scoring, `handoffs/C-C8.json`, commit.

## Notes for whoever continues
- Phase 1 notes in `handoffs/C-progress.md` still apply (run everything from `web/player/`; Playwright starts and stops the mock hub on 8787 and Vite on 5173 itself; one worker).
- The user's real app runs on 8080 and 8443 from the main checkout: never touch those ports.
- **TV feature (owner's, must keep working):** the host page can run in a TV browser over plain HTTP. So nothing new may need a secure context (`crypto.randomUUID`, `navigator.clipboard`) or assume `AudioWorkletNode` exists. `TvControl` calls `/api/tv`, which the mock hub does not have (404 -> the button is simply not shown in tests). An `error FORBIDDEN` from the hub is now treated as "another screen took over" (pauses, suspends audio, shows the overlay).
- Real songs so far: `needs_review`, mean word confidence about 0.3, most words under 0.5 (see `docs/STATUS.md`). A yes/no "unsure" flag would mark nearly every line, so the editor grades confidence in three levels (sure >= 0.6, unsure >= 0.35, very unsure below) and shows it per word, per line, and as a count with a "Next to check" jump.
- Editor conventions: words placed by tap or word-nudge get `confidence: 1`; words whose time was shared out get `null`; lines pasted or added by hand get `0` ("not timed yet") until tapped.
- Mock hub facts that matter for C7: `PUT /api/tracks/{id}/lyrics` there does NOT check the track rules (no 422) and does NOT set `lyrics.status` to `aligned`; re-align only bumps `lyrics.revision` and keeps the lines. The e2e tests fake the 422 and the "job running" 409 with `page.route`.
- A test that closes the hub connection (`controller.hub.close()`) must reconnect before it ends, or the hub keeps a stale cached `playback.state` and the next test's page restores a song onto the stage.
- Patch scripts: write them to a file and run them (`python script.py .`); a bash heredoc with apostrophes or `\n` inside Python strings breaks.
- `ScoreUpdate.linePct` and `ScoreResult.accuracyPct` are 0..1, `points`/`total`/`streak` are integers.
