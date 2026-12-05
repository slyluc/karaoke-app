# Phase 3 — rules that differ from Phase 1

Read `docs/briefs/COMMON.md` first; everything there still applies except where this page says otherwise.

## What changed since Phase 1

- All four modules exist and work together. `docs/STATUS.md` has the state; `tests/integration/` runs the real server with both built pages.
- Contracts are at **v1.1.0**. Read `contracts/README.md` section 8 for what changed: the hub client fixes, the clarifications, and `MicConstraints` fields that may now be `null`.
- You are continuing a module another agent built. Start with that module's `README.md`, then its milestone reports in `handoffs/` (they list what exists, what was measured and what was never verified).

## You work in your own git worktree

- Your working directory is a separate checkout of the repository on its own branch. The main checkout must stay untouched: the user may be testing the app from it. Never write outside your worktree.
- Install what you need inside the worktree (`npm ci` in your module; `uv run --project contracts ...` creates the mock hub's environment by itself).
- **Do commit**, on your branch only: after each milestone is verified, `git add` your module directory and your `handoffs/` files and commit with a short message. Never push, never switch branches, never touch `main`.
- Progress file and reports go in `handoffs/` of your worktree, with new names so nothing from Phase 1 is overwritten: `handoffs/<letter>-phase3-progress.md` and `handoffs/<letter>-<milestone>.json`.

## Still true

- Write only inside your module directory and your `handoffs/` files. `contracts/` is read-only; record change requests in your report.
- Headless tests only (Playwright with the installed Chrome, Vitest); no shared browser pane; your module's Phase 1 ports only; stop every server you start.
- The whole existing test suite of your module must still pass when you finish, and you must have run it.
- Honest reports: `pass` needs evidence from a real run.
