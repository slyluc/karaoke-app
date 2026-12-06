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

Each agent's brief is in `docs/briefs/` (shared rules in `docs/briefs/COMMON.md`). Agents run as background subagents of the orchestrator session; the label is the description they were started with.

| Agent | Label | Directory | Brief | Progress file | State |
|---|---|---|---|---|---|
| A — ML pipeline | `Agent A: ML pipeline` | `pipeline/` | `docs/briefs/A-pipeline.md` | `handoffs/A-progress.md` | **finished 2026-12-05** (A0–A5 reported; orchestrator verification in progress) |
| B — Server | `Agent B: server` | `server/` | `docs/briefs/B-server.md` | `handoffs/B-progress.md` | **finished 2026-12-05** (B1–B6 reported; orchestrator re-ran the suite: 126 passed) |
| C — Player | `Agent C: host player` | `web/player/` | `docs/briefs/C-player.md` | `handoffs/C-progress.md` | **finished 2026-12-05** (C1–C6 reported; orchestrator verification in progress) |
| D — Mobile | `Agent D: phone page` | `web/mobile/` | `docs/briefs/D-mobile.md` | `handoffs/D-progress.md` | **finished 2026-12-05** (D1–D5 reported; orchestrator re-ran: 169 unit and 77 end-to-end tests passed) |

**Pause log**

- 2026-12-05 ~15:43: the 5-hour usage limit stopped all four agents mid-milestone. Reports on disk at that point: A0–A1, B1–B4, C1–C2, D1.
- 2026-12-05 19:12: limit reset; all four resumed in place by the orchestrator (same agents, context intact). No stray processes were left on the dev ports or the GPU.

An agent is finished when its last milestone report exists (`A-A5.json`, `B-B6.json`, `C-C6.json`, `D-D5.json`). When all four exist, Phase 2 (integration) is the orchestrator's next step: review the reports against the code, batch any contract change requests, commit, then wire the real modules together.

To continue an agent that stopped: in the orchestrator session that started it, send it a message (SendMessage to that agent) — it resumes with its context intact; this worked for all four on 2026-12-05. Only if that is not possible (for example in a new session), start a new background subagent whose prompt is "Read `docs/briefs/<X>.md` and `handoffs/<X>-progress.md` in `C:\Users\lucq0\Desktop\Karaoke app`, then continue from where the progress file says."

**Phase 2 — Integration: in progress**

- [x] Reports of B, C, D reviewed and each module's tests re-run by the orchestrator; committed (`901dbdd`)
- [x] Contract fixes from the agents applied (v1.0.1: hub client reconnect bug and close codes, fake pipeline video id and re-align, standalone QR SVG, clarifications in `contracts/README.md` section 8). No wire change. Contracts 26 tests, server 126, player 113, mobile 169 all pass against them
- [x] Real server + built host page + built phone page together: `tests/integration` (Playwright, real server on loopback ports 18080/18443, fake pipeline). 8 checks pass: session, job processing, de-duplication, playback with timed lyrics, phone joins over HTTPS as a live microphone, remote control round trip, queueing from the phone, host reload recovery. Run with `cd tests/integration && npx playwright test`
- [x] Agent A finished (A0–A5); orchestrator re-ran its non-GPU suite (154 passed) and committed it (`a3af9b6`)
- [x] Real server + real pipeline on the GPU: `cd tests/integration && KARAOKE_PIPELINE=real npx playwright test`. A 32 s text-to-speech clip uploaded on the karaoke screen took 129 s, used all first-choice models with no fallback, aligned all six pasted lines, validated, and played with timed lyrics
- [x] `scripts/setup.ps1` (run end to end, exit 0), `scripts/run.ps1` (started with `-LocalOnly`, all pages answered, stopped), `scripts/update-ytdlp.ps1` (written, not run)
- [x] Contracts v1.1.0: `MicConstraints` fields may be null. Tag `v0.1.0` marks this integrated state
- [ ] **With the user** (nothing else is left in this phase): answer the Windows firewall question on the first normal start (or run `server/tools/allow-firewall.ps1` as administrator); install the certificate on a real iPhone and Android phone via the setup page; process a first real YouTube link; listen to the separation and the lyric timing on a real song; measure mouth-to-speaker delay

**First real use (by the user, evening of 2026-12-05, while the orchestrator was paused):** two YouTube links were processed by the real pipeline and are in `data/library`.

| Song length | Lyrics from | Language | Processing time | Models | Lyric result |
|---|---|---|---|---|---|
| 332 s | pasted text | en | 533 s (separate 244, split 211, lyrics 51) | all first choice, no fallback | `needs_review`; mean word confidence 0.32; 340 of 456 words under 0.5; last line ends at 226 s |
| 158 s | LRCLIB (user opted in) | fr | 272 s (separate 120, split 112, lyrics 21) | all first choice, no fallback | `needs_review`; mean word confidence 0.31; 265 of 320 words under 0.5 |

So: the YouTube download, the full pipeline on real songs, the all-interfaces bind and the server's normal start all work, and processing takes about 96–103 s per minute of song, as estimated. Open question for the user: was the lyric timing actually wrong on screen, or is the confidence measure just pessimistic on singing? Either way the `aligned` / `needs_review` threshold needs tuning on real songs, and the pipeline's warning points to a lyric editor that Phase 3 is only now building.

Still never verified: a real phone as microphone (unknown whether the user tried), sound quality of the separation as judged by ear, a real feedback loop, mouth-to-speaker delay.

**Phase 3 — Extras: launched 2026-12-05 (two agents, each in its own git worktree so the main checkout stays stable for the user's testing)**

| Agent | Label | Scope | Brief | Progress file (inside its worktree) | Done when |
|---|---|---|---|---|---|
| C | `Agent C phase 3: editor and scoring` | Lyric editor (C7), scoring on the host (C8) | `docs/briefs/C7-player-extras.md` | `handoffs/C-phase3-progress.md` | `handoffs/C-C8.json` exists on its branch |
| D | `Agent D phase 3: pitch, lyrics, scores` | Pitch detection + score-only fallback (D6), lyrics and scores on the phone (D7) | `docs/briefs/D6-mobile-extras.md` | `handoffs/D-phase3-progress.md` | `handoffs/D-D7.json` exists on its branch |

Worktrees (created by the orchestrator, persistent): `.claude/worktrees/phase3-player` on branch `phase3-player` (Agent C) and `.claude/worktrees/phase3-mobile` on branch `phase3-mobile` (Agent D). Progress files and reports are inside those worktrees' `handoffs/`.

Phase 3 log:

- 2026-12-05 20:53: first launch used the Agent tool's own worktree isolation. The 5-hour limit hit a minute later; both agents had changed nothing, so their worktrees and branches were removed automatically. Nothing was lost, but nothing could be resumed either. **Lesson: create the worktrees yourself (`git worktree add`) and point the agents at them.**
- 2026-12-06 00:14: relaunched as fresh agents in the persistent worktrees above. To continue one that stops: SendMessage to it in the same session, or start a replacement with the same prompt (it reads its `handoffs/<letter>-phase3-progress.md` and `git log` in the worktree).

- 2026-12-06 00:15–00:20: **the owner committed a "TV screen" feature directly on `main`** (`f235803`, `dac5003`): a TV browser can take over the host role over plain HTTP with a six-digit pairing code. It changes `server/` (access, api, pages, realtime, new `tests/test_tv.py`) and `web/player/` (controller, micFeature, micBus, messages, App, StartOverlay, new `TvControl.tsx`). These were not made by the orchestrator: treat them as the owner's and keep them intact. Agent C was told to `git merge main` into `phase3-player` so the editor and scoring are built on top of it. When merging Phase 3 back, expect `main` to have moved again.

- 2026-12-06 ~00:30: **lyric-timing bug from the owner's first real song.** Owner: timing was right until the rap part, which "went by way too quick and did not match". Diagnosis on `trk_rpc9kfc05fqt`: 22 unconfirmed lines (about 230 words) were interpolated into 169–188 s at about 10.5 words/s, capped by a weak 4-word anchor, followed by a 29 s gap with no lyrics; the four lines before the first confirmed line were packed into 0–2.3 s. The 0.1-confidence (interpolated) lines are exactly the wrong ones, so the confidence signal and the `needs_review` threshold are fine. Fix in progress by an agent in worktree `.claude/worktrees/pipeline-rap` (branch `pipeline-rap`): rate cap, pruning of weak anchors that cause a squeeze, spreading over voiced time. When it lands: merge, then the owner can re-align that song (lyrics stage only, no re-separation).

- 2026-12-06 ~00:45: **PAUSED at the owner's request (going to bed).** All three agents were told to save, commit a `WIP:` commit on their branch and stop. The 30-minute resume check was deleted so nothing restarts by itself. To resume: read each worktree's progress file and `git log`, then start a fresh agent per worktree with the same brief (or SendMessage the old agent if still in the same session), and re-create the resume check if wanted.

| Worktree | Branch | Work | Progress file |
|---|---|---|---|
| `.claude/worktrees/phase3-player` | `phase3-player` | C7 lyric editor, C8 scoring (has merged the owner's TV-screen commits) | `handoffs/C-phase3-progress.md` |
| `.claude/worktrees/phase3-mobile` | `phase3-mobile` | D6 pitch + score-only, D7 lyrics and scores on the phone | `handoffs/D-phase3-progress.md` |
| `.claude/worktrees/pipeline-rap` | `pipeline-rap` | Rap/squeezed lyric-timing fix | `handoffs/pipeline-rap-progress.md` |

State at the pause (all three confirmed, trees clean):

- `phase3-player` @ `981e8ba`: C7 lyric editor built and tested (146 unit, 57 e2e); `C-C7.json` not written; last small tap-panel edit only type-checked. C8 scoring not started.
- `phase3-mobile` @ `4384cc3`: D6 done (`be2b4b9`, report written; 281 unit, 88 e2e). D7 half-written and **never compiled**: first step is `npm run typecheck && npm test` in `web/mobile`. Owner decision pending: keep or drop the silent gain-0 fallback that connects the pitch worklet to the output.
- `pipeline-rap` @ `ec3f4d1`: fix done (6 words/s cap, weak-anchor pruning, voiced-time spreading). On the real song the rap now spans 169–214 s at 3.1–5.8 words/s instead of 19–22. Left: full non-GPU suite on the final commit, one re-align + validate with the final code, then merge and re-align the owner's song.

- 2026-12-06 ~13:45: **resumed at the owner's request, on Opus 5.5 only** (owner: "don't use Fable anymore, at max use Opus 5.5"). Orchestrator session switched to Opus 5.5; three fresh agents started with `model: opus` in the same worktrees, each reading its progress file first. Commit trailer is now `Co-Authored-By: Claude Opus 5.5`. Resume check re-created (`17,47 * * * *`, session-only). Decision taken on the owner's open question, as the default: keep the silent gain-0 pitch fallback on the phone, documented.

- 2026-12-06: `pipeline-rap` merged into `main` (`01bfc79`); 169 non-GPU pipeline tests pass on main. The owner's song `trk_rpc9kfc05fqt` in `data/library` is **not yet re-aligned**: the current karaoke screen has no re-align button (that arrives with the C7 editor), so it needs either the editor merge or `POST /api/tracks/trk_rpc9kfc05fqt/realign` with the pasted text while the server runs.

- 2026-12-06: `phase3-player` merged into `main` (`54a697b`): lyric editor (C7) and scoring (C8). Orchestrator re-ran 164 unit tests and the build on main; `web/player/dist` rebuilt. Open: contract request to state whether `pitch.frames.startServerMs` includes mic delay and what scale `rms` uses (decide when merging `phase3-mobile`). Waiting for `phase3-mobile`, then `tests/integration` on the merged build.

- 2026-12-06: `phase3-mobile` merged into `main` (`78f5178`): pitch detection and score-only fallback (D6), lyrics and scores on the phone (D7). Orchestrator re-ran 301 phone unit tests and the build; `web/mobile/dist` rebuilt. `tests/integration` on the fully merged build: **9 passed**, including a new check that the real phone's pitch frames reach the real host's scoring and the phone shows lyrics and its score. Scoring contract clarifications added to `contracts/README.md` section 8. **Phase 3 is complete.** All three worktree branches are merged; the worktrees can be removed.

Shared Phase 3 rules: `docs/briefs/PHASE3.md`. Find the worktrees with `git worktree list`. When an agent finishes: run its module's suites inside the worktree, then merge its branch into `main`, rebuild the pages, and re-run `tests/integration`.

Not started in Phase 3, because they need real songs from the user: pipeline quality tuning (model comparison, `aligned`/`needs_review` thresholds on singing, Danish alignment).

**Phase 4 — Acceptance with the user's phones: not started**

## How to resume after an interruption

1. Read the checklist above and each `handoffs/<agent>-progress.md`.
2. Finished milestones have a `handoffs/<agent>-<milestone>.json` report. Do not redo them.
3. If an agent stopped mid-milestone, continue it (or start a replacement that reads its progress file first). Never run two agents in the same directory.
4. Update this file whenever a phase or an agent's state changes.

## Open items for Phase 2 (integration)

Contract change requests to decide in one batch (from Agent B):

- `PUT /api/tracks/{id}/lyrics`: also answers 422 when the lines break the track rules, and an edit sets `lyrics.status` to `aligned`. Neither is documented.
- Fake pipeline: does not set `source.videoId`, and resets `lyrics.revision` on re-align. The server works around both.
- WebSocket: a remote `role=host` is closed with 4403 and `error FORBIDDEN`; neither is in the contract, and `FORBIDDEN` is not a fatal code in the hub client, so a player page opened on a phone would reconnect forever.

From Agent D (apply after Agent C has finished, so the contracts do not change under a running agent):

- `HubClient.connect()` must cancel a pending reconnect timer (otherwise two sockets can open) and should expose the socket close code. This is a bug in `contracts/ts/ws-client.ts`.
- `MicConstraints` fields should allow null (Safari does not report all three).
- Clarify: whether the first ICE restart goes out immediately; what the host does with `play` when nothing is loaded and `next` on an empty queue.
- Phone-side deviations to document: `connId` continues across reloads (stored per `clientId`); a fresh offer not connected after 12 s counts as failed; failed fresh attempts are spaced 0 / 2 / 4 / 8 / 15 s; a 150 ms settle delay merges a hangup and the following room state into one offer; extra `time.ping` liveness checks.
- Agent D's Playwright suite drives the installed Chrome (`channel: "chrome"`).

Things only the user or real devices can settle:

- Every iPhone-specific behaviour of the phone page is untested (list in `web/mobile/README.md`); no real phone has run it.

- The server has never been bound to all interfaces: that triggers the Windows firewall question, which is the user's to answer (`server/tools/allow-firewall.ps1` is for the user to run).
- Certificate install on a real iPhone and Android phone; the CA key (`data/certs/ca.key`) is unencrypted and has no name constraints.
- The mobile build must use Vite `base: "/m/"` (check in Agent D's output).
- Server additions beyond the brief to keep in mind when wiring: Host/Origin checks on `/api`, `/media`, `/ws`; `setupUrl` carries the token; an extra loopback listener on `[::1]`.

## Surviving usage-limit pauses

The user asked for the build to pause at a usage limit and continue by itself afterwards. What is in place:

- The app's own auto-continue at usage limits (on by default; not disabled in the user's settings).
- A recurring resume check every 30 minutes in the orchestrator session. It is session-only and expires 7 days after 2026-12-05, so **a new orchestrator session must create it again** (CronCreate, `13,43 * * * *`, with a prompt that says: read this file and `handoffs/`, continue the next step, restart stopped agents from their progress files, never duplicate a running agent).
- This file plus the per-agent progress files, so nothing depends on any one session's memory.
- The PC's idle sleep and hibernate timeouts are already "never".

## Decisions and notes

- Subagents do not commit. The orchestrator commits at phase boundaries.
- Dev ports: mock hub 8787 (Agent C) and 8788 (Agent D); Vite player 5173, mobile 5174; server HTTPS 8443, HTTP setup page 8080.
