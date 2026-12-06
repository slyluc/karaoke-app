# Agent D progress — Phase 3

Last updated: 2026-12-06 (session 2, finishing D7)

Worktree: `.claude/worktrees/phase3-mobile`, branch `phase3-mobile`. Everything below is relative to it.

## Milestones
- [x] D6 — pitch detection and the score-only fallback (report: handoffs/D-D6.json, commit be2b4b9)
- [ ] D7 — lyrics and scores on the phone  <- IN PROGRESS (session 2), final verification

## Current step (session 2, 2026-12-06)
Code, CSS, e2e tests, screenshots and README for D7 are done and committed (a366f1d, afc4e96 and the
README commit). Remaining: run all four commands on the final code, write handoffs/D-D7.json, commit.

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
