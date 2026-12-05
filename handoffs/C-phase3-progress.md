# Agent C progress (Phase 3)

Last updated: 2026-12-06 (start of Phase 3)

Worktree: `.claude/worktrees/phase3-player`, branch `phase3-player`. All work happens here; the main checkout is never touched.

## Milestones
- [ ] C7 — lyric editor  <- IN PROGRESS
- [ ] C8 — scoring on the host

## Current step
Briefs, contracts, README and the C1–C6 reports are read. Running the baseline (`npm ci`, `npm test`, `npm run build`) before changing anything.

## Done so far in this milestone
- nothing yet

## Next
- Baseline: `npm ci`, `npm test`, `npm run build` in `web/player`
- C7: pure editor operations in `src/editor/` with Vitest property tests, then the editor feature (`src/app/editorFeature.ts`), the UI (`src/ui/editor/`), Playwright spec `tests/e2e/editor.spec.ts`
- C8: pure scoring maths in `src/scoring/`, `src/app/scoreFeature.ts`, stage UI, Playwright spec `tests/e2e/scoring.spec.ts`

## Notes for whoever continues
- Phase 1 notes in `handoffs/C-progress.md` still apply (run everything from `web/player/`; Playwright starts and stops the mock hub on 8787 and Vite on 5173 itself; one worker).
- The user's real app runs on 8080 and 8443 from the main checkout: never touch those ports.
- Mock hub facts that matter for C7: `PUT /api/tracks/{id}/lyrics` there does NOT check the track rules (no 422) and does NOT set `lyrics.status` to `aligned`; re-align only bumps `lyrics.revision` and keeps the lines. A lyrics edit changes the mock's in-memory fixture track for the rest of the run, so e2e cleanup must put the fixture lyrics back.
- `ScoreUpdate.linePct` and `ScoreResult.accuracyPct` are 0..1, `points`/`total`/`streak` are integers.
