# Agent D progress — Phase 3

Last updated: 2026-12-06 (session 2, finishing D7)

Worktree: `.claude/worktrees/phase3-mobile`, branch `phase3-mobile`. Everything below is relative to it.

## Milestones
- [x] D6 — pitch detection and the score-only fallback (report: handoffs/D-D6.json, commit be2b4b9)
- [x] D7 — lyrics and scores on the phone (report: handoffs/D-D7.json)

## Current step
Phase 3 work of agent D is complete. Final run on the final code: build ok, npm test 301 passed,
npm run test:e2e 101 passed (7.0 min), npm run test:e2e:build 3 passed. Ports 8788/5174 free.

## Done in session 2
- Type-check of the WIP: one unused import fixed. Unit tests 301 passed.
- SongPanel mounted at the top of MicTab (above the blocker cards); `data-song` on `.mic` shrinks the disc.
- CSS for song, lyrics, word fill, score strip, results.
- Toast on score.final when the singer is on another tab (app.ts).
- Break countdown now runs until the next line starts (it used to stop at 4 s and switch to "waiting").
- Results card replaces the finished song's card (song ended + results in).
- tests/e2e/lyrics.spec.ts (7 tests) and 6 new screenshots 70-76 in states.spec.ts, all passing.
- README section "Lyrics and scores (D7)" and the paragraph on the gain-0 fallback (kept by owner decision).
- Gotcha: fake clientIds in score messages must match ^cli_[0-9a-z]{8}$ or the hub drops them silently.

## Notes for whoever continues
- The Bash tool's heredocs fail when the body has both kinds of quotes or backticks. Use the Edit/Write tools.
- D6 design decisions are in `src/pitch/engine.ts` and the README sections "Pitch detection (D6)" and "Score-only (D6)".
- "If scoring is off or the song has no reference, show nothing about scores": the phone shows scores only when the host
  sends them, and never for a track whose `pitch` is null.
- The mock hub keeps lyric edits in memory for the whole test run: restore what a test changes.
- Everything in `handoffs/D-progress.md` (Phase 1 notes) still applies.
