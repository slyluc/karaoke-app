# Agent D progress — Phase 3

Last updated: 2026-12-06 (session 1, PAUSED on request in the middle of D7)

Worktree: `.claude/worktrees/phase3-mobile`, branch `phase3-mobile`. Everything below is relative to it.

## Milestones
- [x] D6 — pitch detection and the score-only fallback (report: handoffs/D-D6.json, commit be2b4b9)
- [ ] D7 — lyrics and scores on the phone  <- IN PROGRESS, paused

## Current step
Paused by the coordinator (owner asked for all building and testing to stop). D7 is partly written and committed as WIP.
No server of mine is running; ports 8788 and 5174 were free after the last run.

## State of the tree at the pause — READ THIS FIRST
- D6 (commit be2b4b9) was fully verified: `npm test` 281 passed, `npm run test:e2e` 88 passed (9.0 min),
  `npm run test:e2e:build` 3 passed.
- The WIP commit on top adds D7 files. **It has NOT been type-checked, built or tested as a whole**: the pause came
  before I could run anything, and my build/test commands were then refused. First thing to do on resume:
  `cd web/mobile && npm run typecheck && npm test` and fix whatever shows up.
- What was checked before the pause: `tests/unit/lyrics-scores.test.ts` passed (20 tests; total then 301) against
  `src/hub/nowPlaying.ts`, `src/hub/scores.ts`, `src/lib/lyricView.ts`.
- Written after that and never compiled: `src/ui/SongPanel.tsx`, the `nowPlaying` / `scores` wiring in `src/app.ts`,
  `Api.getTrack` in `src/lib/api.ts`.

## Done so far in D7
- `src/hub/nowPlaying.ts`: track for `playback.state.trackId` via `GET /api/tracks/{id}`; refetch on a newer
  `lyricsRevision` (once per announcement) and on `tracks.changed` updated; retry after an error when the hub reopens.
- `src/hub/scores.ts`: pure reducers for `score.update` / `score.final` / playback changes, `Scores` store, wording helpers.
- `src/lib/lyricView.ts`: what the lyric display shows (singing / waiting / break / done) from `locateLyric`.
- `src/ui/SongPanel.tsx`: lyrics with word highlight (requestAnimationFrame, one CSS variable per frame), next line,
  score strip, results card. NOT yet mounted anywhere.
- `src/app.ts`: `app.nowPlaying`, `app.scores`. `src/lib/api.ts`: `getTrack`.

## Next (D7), in order
1. Type-check and unit-test the WIP (see above).
2. Mount `<SongPanel />` at the top of `MicTab` (`src/ui/MicTab.tsx`), also above the blocker cards, so phones without a
   microphone get lyrics too. Add `data-song` on `.mic` (use `useHasSong()`) and shrink the hero disc while a song shows.
3. CSS in `src/styles.css` for `.song`, `.lyrics`, `.lyrics__line`, `.lw[data-s]` (the `now` word filled by `--p` with a
   background-clip text gradient), `.lyrics__next`, `.lyrics__wait`, `.scorestrip`, `.results`.
4. Toast on `score.final` when the singer is on another tab (in `app.ts`).
5. E2E `tests/e2e/lyrics.spec.ts` against the mock hub: lyrics follow playback (demo track line 1 is 4.0–5.95 s
   "Testing one two three"), seek, pause, the 15.5–22 s break, track change to `trk_demo00000002` (no lyrics, no pitch),
   a revision change (PUT `/api/tracks/{id}/lyrics` on the mock hub with `baseRevision`, then the host stand-in publishes
   `lyricsRevision`; PUT the original lines back afterwards, the mock hub is shared by all specs), `lyrics.offsetMs`,
   `score.update` / `score.final` via `window.host.send(...)`, nothing about scores for a track without `pitch`,
   a phone with the microphone off or room-full still shows lyrics and results.
6. Screenshots in `tests/e2e/states.spec.ts` for each new screen (lyrics singing, break, no lyrics, score strip, results,
   score-only with lyrics). Layout check at 360 px.
7. All four commands (`npm run build`, `npm test`, `npm run test:e2e`, `npm run test:e2e:build`), README section for D7,
   `handoffs/D-D7.json`, commit.

## Notes for whoever continues
- The Bash tool's heredocs fail when the body has both kinds of quotes or backticks. Use the Edit/Write tools.
- D6 design decisions are in `src/pitch/engine.ts` and the README sections "Pitch detection (D6)" and "Score-only (D6)".
- "If scoring is off or the song has no reference, show nothing about scores": the phone shows scores only when the host
  sends them, and never for a track whose `pitch` is null.
- The mock hub keeps lyric edits in memory for the whole test run: restore what a test changes.
- Everything in `handoffs/D-progress.md` (Phase 1 notes) still applies.
