# Build status

Read this file first when resuming work. It is kept current by the orchestrator session.
The plan is in `docs/PLAN.md`; the contract spec is in `contracts/README.md`.

Last updated: 2026-12-05

## Where the build stands

**Phase 0 — Foundations (orchestrator): DONE** (tag `contracts-v1.0.0`)

- [x] git repo, directory skeleton, `docs/PLAN.md`
- [x] `contracts/` Python package: models, WS events, reference hub, validator
- [x] Fixtures (demo tracks, WS samples, canned pipeline runs), fake pipeline, mock hub
- [x] Generated JSON Schemas and TypeScript types, typed WS client
- [x] Contract tests green (24 passed), TypeScript typecheck clean, mock hub smoke-tested over HTTP
- [x] Contract freeze: commit + tag `contracts-v1.0.0`

**Phase 1 — Parallel build (four subagents): launched 2026-12-05**

Each agent's brief is in `docs/briefs/`. Agents run as background subagents of the orchestrator session, named below.

| Agent | Name | Directory | Brief | Progress file | State |
|---|---|---|---|---|---|
| A — ML pipeline | `agent-a-pipeline` | `pipeline/` | `docs/briefs/A-pipeline.md` | `handoffs/A-progress.md` | running |
| B — Server | `agent-b-server` | `server/` | `docs/briefs/B-server.md` | `handoffs/B-progress.md` | running |
| C — Player | `agent-c-player` | `web/player/` | `docs/briefs/C-player.md` | `handoffs/C-progress.md` | running |
| D — Mobile | `agent-d-mobile` | `web/mobile/` | `docs/briefs/D-mobile.md` | `handoffs/D-progress.md` | running |

To restart an agent that stopped: start a new background subagent whose prompt is "Read `docs/briefs/<X>.md` and `handoffs/<X>-progress.md` in `C:\Users\lucq0\Desktop\Karaoke app`, then continue from where the progress file says."

**Phase 2 — Integration: not started**

**Phase 3 — Hardening and extras: not started**

**Phase 4 — Acceptance with the user's phones: not started**

## How to resume after an interruption

1. Read the checklist above and each `handoffs/<agent>-progress.md`.
2. Finished milestones have a `handoffs/<agent>-<milestone>.json` report. Do not redo them.
3. If an agent stopped mid-milestone, continue it (or start a replacement that reads its progress file first). Never run two agents in the same directory.
4. Update this file whenever a phase or an agent's state changes.

## Decisions and notes

- Subagents do not commit. The orchestrator commits at phase boundaries.
- Dev ports: mock hub 8787 (Agent C) and 8788 (Agent D); Vite player 5173, mobile 5174; server HTTPS 8443, HTTP setup page 8080.
