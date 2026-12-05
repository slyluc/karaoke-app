# Handoffs

Two kinds of file live here. Both exist so that work can stop at any moment (for example at a usage limit) and be picked up again without redoing anything.

## Progress file — `handoffs/<agent>-progress.md`

One per agent (`A`, `B`, `C`, `D`). Update it **every time you finish a meaningful step**, not only at the end. A fresh agent must be able to continue from this file alone.

```markdown
# Agent <X> progress

Last updated: <date and time>

## Milestones
- [x] X1 — short name (report: handoffs/X-X1.json)
- [ ] X2 — short name  <- IN PROGRESS
- [ ] X3 — short name

## Current step
What you are doing right now, in two or three lines.

## Done so far in this milestone
- file or feature, and how it was checked

## Next
- the next concrete actions, in order

## Notes for whoever continues
- decisions made and why, traps found, commands that work
```

## Milestone report — `handoffs/<agent>-<milestone>.json`

Written once when a milestone is complete, following `TEMPLATE.json` exactly.

Rules:

- `"result": "pass"` needs `evidence` copied from a real run. Anything you did not run is `"not_run"` and is repeated under `unverified`.
- `filesTouchedOutsideDomain` must be empty. If you need a contract change, add it to `contractChangeRequests` and keep working against the current contracts.
- `"status": "blocked"` must say in `nextSteps` what is needed and from whom.
- Do not commit. The orchestrator commits at phase boundaries.
