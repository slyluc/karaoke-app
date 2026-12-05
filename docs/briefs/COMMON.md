# Rules for every build agent

You are one of four agents building a private, local karaoke app in parallel. Each agent owns one directory. The orchestrator owns `contracts/`, `docs/` and `scripts/`, integrates the four modules afterwards, and reads your reports.

Project root: `C:\Users\lucq0\Desktop\Karaoke app` (note the space: quote every path in every command and subprocess call).

## Read first, in this order

1. `handoffs/<your letter>-progress.md` — **if it exists you are resuming interrupted work.** Continue from where it says. Do not redo finished milestones.
2. Your own brief in `docs/briefs/`.
3. `contracts/README.md` — the interfaces you must honour. Read all of it.
4. `docs/PLAN.md` — sections 1, 3 and 5, and your own part of section 4.
5. `handoffs/README.md` and `handoffs/TEMPLATE.json` — how to report.

## Boundaries

- Write only inside your own directory, plus `handoffs/<your letter>-progress.md` and `handoffs/<your letter>-<milestone>.json`.
- `contracts/` is read-only. If it is missing something or seems wrong, record a `contractChangeRequests` entry in your next report, work around it inside your own module, and carry on.
- Never read from or depend on another agent's directory. The other modules do not exist yet as far as you are concerned; use the fixtures, the mock hub and the fake pipeline.
- No git commands that change anything (`add`, `commit`, `stash`, `checkout`, `reset`). The orchestrator commits.
- Do not start further subagents.
- Do not use the shared browser pane tools (`mcp__Claude_Browser__*`): four agents would collide in it. Use headless browser tests instead.

## Work so that it survives interruption

The session can be paused at any moment (usage limits) and you may be replaced by a fresh agent with no memory. Therefore:

- Create `handoffs/<letter>-progress.md` before your first real step and update it after every meaningful step: what is done, what is in progress, what is next, and anything the next agent must know. Use the format in `handoffs/README.md`.
- Finish and verify one milestone at a time, in order. Write `handoffs/<letter>-<milestone>.json` when each is complete, then move on without waiting for a review.
- Keep the tree runnable: never leave a half-edited file as the only record of a decision.

## Environment

- Windows 11. Shell tools available: PowerShell 5.1 and Git Bash. Python 3.12 with `uv` 0.12, Node 22 with npm 11, git, ffmpeg (on PATH).
- Python: always a project-local environment through `uv` (`uv sync`, `uv run`). Node: project-local `npm install`. Nothing global.
- Do not change system settings: no firewall rules, no certificate trust store changes, no PATH or registry edits, no global installs, no scheduled tasks. If the app needs one, write the instructions (or a script for the user to run themselves) and say so in your report.
- Network: package registries only (PyPI, npm, the PyTorch wheel index). Agent A may also fetch model weights. No other outbound requests, no telemetry.
- Start long commands in the background with a timeout and check on them sparingly. Stop every server or process you start, and free its port, before you finish a step.
- Ports are assigned in `contracts/README.md` section 8. Use only yours.
- Text files are UTF-8 with LF line endings. Make Python subprocesses emit UTF-8 (`PYTHONIOENCODING=utf-8` or `sys.stdout.reconfigure`).

## Quality bar

- Follow the contracts exactly: wire form is camelCase, unknown fields are rejected, error codes come from the `ErrorCode` enum.
- Every user-facing message is plain language a non-technical singer could act on.
- Handle the edge cases listed in `docs/PLAN.md` section 5 for your module.
- Tests are part of each milestone, and you must actually run them.

## Reporting honestly

- A check is `"pass"` only with evidence copied from a real run. Anything you did not run is `"not_run"` and listed under `unverified`. A truthful "partial" is far more useful than an optimistic "complete".
- Record real measurements where the template asks for them.
- When everything in your brief is done (or you are genuinely blocked), end with a short final message: milestones completed, reports written, what is unverified, what is blocked and why.
