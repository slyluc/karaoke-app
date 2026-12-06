# Karaoke contracts — v1.0.0

This directory is the glue between the four modules. Every boundary in the app is defined here: as Pydantic models (`karaoke_contracts/`), generated JSON Schemas (`schemas/`), generated TypeScript types (`ts/`), and fixtures that are valid examples of all of them (`fixtures/`).

**The contracts are frozen.** Module agents read this directory and never edit it. If something is missing or wrong, put a `contractChangeRequests` entry in your handoff report and keep working against the current version.

## Contents

| Path | What it is |
|---|---|
| `karaoke_contracts/models.py` | Track, Job, pipeline events, REST bodies, error codes, id helpers |
| `karaoke_contracts/ws.py` | WebSocket envelope, every event payload, the routing table `WS_EVENTS` |
| `karaoke_contracts/hub.py` | Reference hub: the routing rules as code. The real server wraps this class |
| `karaoke_contracts/validate.py` | `validate_track()`: schema plus the rules a schema cannot express |
| `karaoke_contracts/fake_pipeline.py` | Stand-in pipeline with the real command-line contract |
| `karaoke_contracts/mock_hub.py` | Mock server (REST + WebSocket) for frontend work |
| `schemas/*.json` | Generated. `contracts.schema.json` holds every type; `ws-events.json` is the routing table |
| `ts/types.ts`, `ts/events.ts` | Generated TypeScript types and the event map |
| `ts/ws-client.ts`, `ts/timing.ts` | Hand-written: typed hub client, shared position/lyric maths |
| `fixtures/` | Demo tracks with audio, one sample per WS event, canned pipeline runs, REST samples |
| `tests/` | 24 tests that pin all of the above |

## Using the contracts

**Python** (pipeline, server) — add a path dependency in your own `pyproject.toml`:

```toml
dependencies = ["karaoke-contracts"]

[tool.uv.sources]
karaoke-contracts = { path = "../contracts", editable = true }
```

```python
from karaoke_contracts import Track, Job, PipelineRequest, parse_pipeline_event, ErrorCode
from karaoke_contracts.ws import WS_EVENTS, PlaybackState, JobProgress
from karaoke_contracts.hub import Hub
from karaoke_contracts.validate import validate_track
```

Python attributes are snake_case; the wire form is camelCase. Always serialise with `model.to_json_dict()` / `model.to_json_str()` and parse with `Model.model_validate(...)` / `model_validate_json(...)`. Unknown fields are rejected.

**TypeScript** (player, mobile) — alias the `ts/` folder in Vite and `tsconfig.json`:

```ts
// vite.config.ts
resolve: { alias: { "@contracts": path.resolve(__dirname, "../../contracts/ts") } }
// tsconfig.json
"paths": { "@contracts": ["../../contracts/ts/index.ts"], "@contracts/*": ["../../contracts/ts/*"] }
```

```ts
import { HubClient, hubUrl, livePosition, locateLyric, type Track, type PlaybackState } from "@contracts";
```

## Conventions

- **Ids**: `trk_` / `job_` / `upl_` + 12 chars of `[0-9a-z]`; `cli_` / `q_` + 8 chars.
- **Times**: song positions are seconds (float) from the start of the stems. Clock times are milliseconds since the Unix epoch on the server's clock.
- **Gains**: linear, `1.0` is unity. Stem and master gains are 0..1, microphone gain 0..2.
- **Errors**: one shape everywhere, `{ "error": { "code", "message", "stage", "retryable", "details" } }` for REST, and the `error` WebSocket message `{ code, message, replyTo }`. Codes are the `ErrorCode` enum. `message` is written for the person using the app.

## 1. Track

`Track` is both `track.json` on disk and the body of `GET /api/tracks/{id}`. Schema: `schemas/track.schema.json`. Example: `fixtures/tracks/trk_demo00000001/track.json`.

A track directory (`<data>/library/<trackId>/`):

```
request.json            written by the server before a pipeline run
track.json              written by the pipeline last, atomically (temp file + rename)
stems/instrumental.flac
stems/lead.flac
stems/backing.flac      absent when audio.stems.backing is null
pitch.json              PitchData: { hopMs, f0[] }, absent when pitch is null
thumbnail.jpg           optional
work/                   pipeline-private intermediates and stage markers
```

Rules beyond the schema (enforced by `validate_track`):

- Stems are FLAC, 44.1 kHz, stereo, identical length, sample-aligned. `durationSec` matches them within 50 ms.
- `instrumental + lead + backing` adds up to the original mix. When `backing` is null, `lead` holds all vocals.
- Lines are in time order and do not overlap. Inside a line, words are in order and do not overlap. `line.start` is the first word's start and `line.end` the last word's end.
- `lyrics.status` and `lyrics.source` are both `none` or neither. `none` means no lines.
- All paths are relative to the track directory with forward slashes. They are served at `/media/{trackId}/{path}`.
- `lyrics.offsetMs` is a user-set shift applied at render time: the lyric clock is `position - offsetMs / 1000`.
- `lyrics.revision` increases on every change to the lyrics (edit or re-align).

Check a directory from the command line: `python -m karaoke_contracts.validate <track dir> --audio`.

## 2. Jobs and the pipeline command line

`JobRequest` is the body of `POST /api/jobs`; `Job` is what the server reports. A `Job.progress` is the progress of the whole job (0..1).

The server runs one pipeline process per job and never more than one at a time:

```
<pipeline command> run --request "<workdir>/request.json" --workdir "<workdir>"
<pipeline command> doctor
```

The real command is `uv run --project pipeline python -m karaoke_pipeline`. The stand-in is `python -m karaoke_contracts.fake_pipeline`. The server takes the command from configuration so tests can swap them.

- `request.json` is a `PipelineRequest`: the track id to produce, the `JobRequest`, the absolute path of an uploaded file (uploads only), the model cache directory, the maximum duration, and `onlyStages` when only part of the pipeline should run (re-align uses `["lyrics", "finalize"]`).
- **stdout** carries only events: one JSON object per line, UTF-8, flushed after each line. The server ignores (and logs) any line that is not valid JSON.
- **stderr** is free-form log text.
- **Events** (`PipelineEvent`, schema `schemas/pipeline-event.schema.json`, examples `fixtures/pipeline/*.ndjson`): `stage_start`, `progress` (0..1 within the stage), `warning`, `stage_done`, and exactly one terminal event: `done` or `error`. Emit `progress` at least every couple of seconds during long stages.
- **Exit code** 0 after `done`, 1 after `error`. Any other exit, or exiting with no terminal event, is a crash: the server reports `INTERNAL`, retryable.
- **Cancellation**: the server kills the process tree. The pipeline must be safe to kill at any moment: `track.json` only ever appears complete, and a stage marker is written only after that stage's outputs are complete.
- **Resume**: running again on the same work directory reuses finished stages (`stage_done` with `skipped: true`).
- **Re-align** must work from `stems/` and `track.json` alone, because the server may delete `work/` after a successful run.
- **Stage order**: `ingest`, `separate`, `split_vocals`, `lyrics`, `pitch`, `finalize`. `index`/`count` in `stage_start` count only the stages of this run.
- The pipeline sets `source.videoId` for YouTube sources.

Failures that still leave a playable track are warnings, not errors: no backing split → `backing: null`; alignment failed → `lyrics.status` `needs_review` or `none`; pitch failed → `pitch: null`. Each is also recorded in `pipeline.warnings`. Known warning codes are in `models.WARNING_CODES`.

`doctor` prints one `DoctorReport` JSON object on stdout and exits 0 when the environment is usable.

## 3. REST API

Bodies are the named models. Every non-2xx response is an `ApiError`.

| Method and path | Request | Response | Notes |
|---|---|---|---|
| `POST /api/uploads` | multipart field `file` | `UploadResponse` | |
| `POST /api/jobs` | `JobRequest` | `202 CreateJobResponse{job}` | Same YouTube video as an existing track: `200 CreateJobResponse{existingTrackId}`. Same video as a queued or running job: `202` with that job |
| `GET /api/jobs` | | `JobList` | Newest first |
| `GET /api/jobs/{id}` | | `Job` | |
| `DELETE /api/jobs/{id}` | | `Job` | Cancels a queued or running job |
| `POST /api/jobs/{id}/retry` | | `202 CreateJobResponse{job}` | Failed or cancelled jobs only, else `409 CONFLICT`. Finished stages are reused |
| `GET /api/tracks` | | `TrackList` | Summaries, newest first |
| `GET /api/tracks/{id}` | | `Track` | |
| `PUT /api/tracks/{id}/lyrics` | `LyricsUpdate` | `Track` | `409 CONFLICT` when `baseRevision` is stale or a job is running on the track. Keeps a backup of the first version |
| `POST /api/tracks/{id}/realign` | `RealignRequest` | `202 CreateJobResponse{job}` | Runs only the lyrics stages |
| `DELETE /api/tracks/{id}` | | `{}` | Local only |
| `GET /media/{trackId}/{path}` | | file | Supports `Range` |
| `GET /api/session` | | `SessionInfo` | Local only |
| `GET /api/settings`, `PUT /api/settings` | `Settings` | `Settings` | `PUT` is local only |
| `GET /api/health` | | `Health` | |

Status codes: `400 BAD_REQUEST`, `401 UNAUTHORIZED`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 CONFLICT`, `422 VALIDATION_ERROR`, `500 INTERNAL`.

**Access rule** (real server; the mock hub has none):

- A request is *local* when it comes from loopback or from one of the server machine's own addresses. Local requests need no token. The host page is always local.
- Every other request to `/api/*`, `/media/*` or `/ws` must carry the room token, as the header `X-Karaoke-Token` or the query parameter `t`. Otherwise `401 UNAUTHORIZED` (WebSocket: close code 4401).
- "Local only" endpoints answer `403 FORBIDDEN` to non-local requests even with a token. `role=host` on the WebSocket is local only.
- The token is random, created when the server starts, and is part of the join link in the QR code.
- Static pages (`/` player, `/m/` mobile) and the plain-HTTP certificate setup page are open to the LAN.

After any library change the server broadcasts `tracks.changed`. After any job status change it broadcasts `job.updated`, `job.completed` or `job.failed`.

## 4. WebSocket hub

Connect to `/ws?role=host|phone&t=<token>&name=<name>&clientId=<id>`. `clientId` is optional: the server assigns one in `hello`, and a client passes it back when it reconnects.

**Envelope** — what the server delivers:

```json
{ "v": 1, "type": "playback.state", "ts": 1765000000000, "from": "cli_host0001", "to": null, "payload": {} }
```

A client sends `{ "v": 1, "type", "to", "payload" }`. The server stamps `ts` and `from` (a `clientId` or `"server"`) and ignores any a client supplies. `to` matters only for messages a host addresses to one phone.

**Routing table** — generated from `WS_EVENTS` into `schemas/ws-events.json` and `ts/events.ts`:

| Type | Sent by | Delivered to | Payload model |
|---|---|---|---|
| `hello` | server | the joining client | `Hello` |
| `error` | server | one client | `WsError` |
| `time.ping` → `time.pong` | any client → server | reply to sender | `TimePing` / `TimePong` |
| `room.state` | server | everyone | `RoomState` |
| `job.progress`, `job.updated`, `job.completed`, `job.failed` | server | everyone | `JobProgress`, `JobUpdated`, `JobCompleted`, `JobFailed` |
| `tracks.changed` | server | everyone | `TracksChanged` |
| `playback.state` | host | everyone else, **cached** | `PlaybackState` |
| `playback.command` | phone | host | `PlaybackCommand` |
| `mixer.state` | host | everyone else, **cached** | `MixerState` |
| `mixer.command` | phone | host | `MixerCommand` |
| `queue.state` | server | everyone | `QueueState` |
| `queue.command` | any client | server | `QueueCommand` |
| `mic.state` | phone | everyone else | `MicStateMsg` |
| `mic.level` | host | the phone in `to` (dropped silently if gone) | `MicLevel` |
| `mic.panic` | phone | host | `MicPanic` |
| `pitch.frames` | phone | host (dropped silently if no host) | `PitchFrames` |
| `rtc.offer` | phone | host | `RtcOffer` |
| `rtc.answer` | host | the phone in `to` | `RtcAnswer` |
| `rtc.ice` | phone → host, or host → the phone in `to` | | `RtcIce` |
| `rtc.hangup` | phone → host, host → the phone in `to`, or server | | `RtcHangup` |
| `score.update`, `score.final` | host | everyone else | `ScoreUpdate`, `ScoreFinal` |

One sample of each is in `fixtures/ws/<type>.json`.

**Hub behaviour** (implemented in `hub.py`, pinned by the tests):

- On join a client receives `hello`, then the cached `playback.state` and `mixer.state` if any, then `queue.state`. Everyone then receives `room.state`.
- There is one host. A new host connection replaces the old one: the old socket gets `error HOST_REPLACED` and is closed, phones get `rtc.hangup { reason: "host_left" }`, and `room.state.hostEpoch` goes up by one. **Phones re-offer their microphone whenever `hostEpoch` changes.**
- A client that connects again with a `clientId` already in use replaces the older socket (`error CLIENT_REPLACED`). If it was a phone, the host gets `rtc.hangup { reason: "peer_reconnected" }` from that phone's id.
- When a phone's socket closes, the host gets `rtc.hangup { connId: null, reason: "peer_left" }` with `from` set to that phone. When the host's socket closes, phones get `rtc.hangup { reason: "host_left" }` from `"server"` and `hostConnected` becomes false. `connId: null` means every connection with that peer.
- At most `maxMics` (4) phones may hold a microphone slot. A slot is taken by the first `rtc.offer` or by a `mic.state` other than `off`, and released by `mic.state { status: "off" }` or disconnecting. A phone over the limit gets `error ROOM_FULL` and its message is not forwarded. Phones without a slot still work as remotes.
- `mic.state` updates the phone's entry in `room.state` (`mic`, `muted`).
- When the host is on the server's own machine, the hub replaces mDNS `*.local` hostnames with the server's LAN IP in `rtc.answer` SDP and in host `rtc.ice` candidates.
- A message of the wrong shape gets `error VALIDATION_ERROR` with `replyTo` set. A sender not allowed to send a type gets `FORBIDDEN`. A command with no host connected gets `NO_HOST`.
- `queue.command`: `add { trackId }`, `remove { queueId }`, `move { queueId, toIndex }`, `clear`. The server owns the queue and broadcasts `queue.state` (to the sender too) after every change. The currently playing track is not in the queue: when the host starts the next song it removes item 0 and loads it.

**Who owns what**

- The **host** owns playback and mixer state. Phones send `playback.command` / `mixer.command`; the host applies them and publishes the new state. A host that reloads receives its last cached states and should restore the mixer, restore the track and position **paused**, and publish a fresh `playback.state` straight away.
- `playback.state.positionSec` is the position being **heard** at `atServerMs` (the host subtracts its audio output latency). The host sends it on every change and once per second while playing. Anyone derives the live position with `livePosition(state, hub.serverNow())`.
- `mixer.command.path` is one of `stems.instrumental`, `stems.lead`, `stems.backing`, `master`, `micMonitor`, `micMaster`, `mics.<clientId>.gain`, `mics.<clientId>.muted`, `mics.<clientId>.reverb`.
- `mixerState.micMonitor = false` is "voices are not played on top": microphones still drive meters and scoring but are silent in the speakers.
- `mic.panic` makes the host mute every microphone at once (and publish the resulting `mixer.state`).
- The **server** owns jobs, the library and the queue.

## 5. WebRTC signaling

```
Phone                          Hub                                  Host
  |-- WS connect role=phone ----->|
  |<-- hello {iceServers: []} ----|-- room.state ------------------->|
  |  tap "Enable mic" -> getUserMedia (once), then RTCPeerConnection
  |-- rtc.offer {connId, sdp} --->|-- rtc.offer (from = phone) ----->|
  |<-- rtc.answer {connId, sdp} --|<-- rtc.answer (to = phone) ------|
  |<------- rtc.ice {connId, candidate | null}, both directions ---->|
  |=========== one mono Opus track, direct on the LAN ==============>|
  |<-- mic.level -----------------|<---------------------------------|
```

- The phone always offers and the host always answers. One peer connection per phone, audio only, phone → host.
- `connId` starts at 1 and increases with every new attempt by that phone. Both sides ignore `rtc.*` messages whose `connId` is older than the current one.
- `iceServers` is empty: LAN host candidates only. The phone must call `getUserMedia` **before** creating the peer connection so its candidates carry its real address; nothing may depend on `.local` names resolving.
- Low-delay Opus: the answer the phone applies carries `a=ptime:10`, and the Opus `fmtp` line has `usedtx=0;stereo=0`. (The host adds these to its answer.) Check for about 100 packets per second in `getStats`.
- The host attaches every remote stream to a muted `<audio>` element as well as to Web Audio, and leaves `jitterBufferTarget` unset.
- Recovery: ICE `disconnected` for over 3 s, or `failed` → the phone sends a new `rtc.offer` with `iceRestart: true` (same `connId`), up to 3 times, 1 s / 2 s / 4 s apart. After that it sends `rtc.hangup` and starts over with `connId + 1`.
- Either side ends a connection with `rtc.hangup { connId, reason }`.
- Capture constraints are plain values, not `exact`: `echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1`. `mic.state.constraints` reports what `track.getSettings()` actually returned.

## 6. Scoring

Scores do not depend on the audio stream. A phone detects pitch locally and sends `pitch.frames` about five times a second: contiguous frames, `startServerMs` being the server-synced capture time of the first frame, `f0` in Hz with 0 for unvoiced, `rms` the level of each frame. The host maps frames to song positions with its playback clock, compares them with the track's `pitch.json`, and publishes `score.update` at the end of each line and `score.final` at the end of the song. A phone whose audio connection fails keeps sending `pitch.frames` and reports `mic.state { status: "score_only" }`.

## 7. Fixtures and tools

| Fixture | Use |
|---|---|
| `fixtures/tracks/trk_demo00000001/` | 32 s synthetic song. Three stems, 7 word-timed lines, pitch. The lead stem has a click at every word start, so highlight timing can be judged by ear. Lines 3, 4, 6, 7 have a backing voice; 15.5 s – 22 s is an instrumental break |
| `fixtures/tracks/trk_demo00000002/` | 8 s degraded track: no lyrics, `backing: null`, `pitch: null`, with warnings |
| `fixtures/audio/demo_mix.flac` | Full mix of the demo song, for pipeline plumbing tests |
| `fixtures/ws/<type>.json` | One valid envelope per message type |
| `fixtures/pipeline/*.ndjson` | Canned runs: `success`, `fallback`, `fail-download`, `fail-oom` |
| `fixtures/requests/`, `fixtures/rest/` | Sample request and response bodies |

**Mock hub** — everything in sections 3–5 without a real backend, on plain HTTP for localhost:

```
uv run --project contracts --extra mock python -m karaoke_contracts.mock_hub --port 8787
```

`POST /api/jobs` runs the fake pipeline in-process. Put a marker in the YouTube URL to choose the outcome: `fail-download`, `fail-oom`, `fallback`, `hang` (runs until cancelled) or `crash`. `--step 1.0` slows the fake progress down; `--join-url` sets the link inside the QR code.

**Fake pipeline** — the real command-line contract, canned behaviour:

```
python -m karaoke_contracts.fake_pipeline run --request <request.json> --workdir <dir>
```

Scenario from `KARAOKE_FAKE_SCENARIO` (`success`, `fallback`, `fail-download`, `fail-oom`, `hang`, `crash`) or from the same URL markers. `KARAOKE_FAKE_STEP_SEC` sets the delay between events. `crash` prints a non-JSON line and exits 3 with no terminal event.

**Regenerating** (orchestrator only):

```
cd contracts
uv run python tools/make_fixtures.py
uv run python -m karaoke_contracts.export
npm run gen:ts && npm run typecheck
uv run pytest -q
```

## 8. Clarifications and changes since the freeze (v1.0.1)

No wire format changed. These are fixes to the helpers and answers to questions the module agents raised.

**Fixed**

- `ts/ws-client.ts`: `connect()` now cancels a pending automatic reconnect (two sockets could open before). `lastCloseCode` exposes the last WebSocket close code. Close codes 4400, 4401 and 4403 stop reconnecting and set `fatalCode` to `BAD_REQUEST`, `UNAUTHORIZED` or `FORBIDDEN`.
- Fake pipeline: sets `source.videoId` from the URL, and a re-align run keeps the existing track and only bumps `lyrics.revision`.
- Mock hub: the QR codes in `SessionInfo` are standalone SVG documents (`xmlns` and `viewBox`), as the real server's are.

**Clarified**

- WebSocket close codes: 4400 bad parameters, 4401 missing or wrong token, 4403 `role=host` from a non-local client (the server also sends `error FORBIDDEN` first). An `error FORBIDDEN` *message* for a single disallowed message type does not end the connection.
- `PUT /api/tracks/{id}/lyrics` answers `422 VALIDATION_ERROR` when the submitted lines break the track rules of section 1. A successful edit sets `lyrics.status` to `aligned`: a person has reviewed it.
- `playback.state.atServerMs` may be slightly in the future (up to about 100 ms) right after a start, so that `positionSec` is never negative. `livePosition()` handles this.
- ICE recovery timing: the first restart offer goes out as soon as ICE has been `disconnected` for 3 s or reports `failed`; the 1 s / 2 s / 4 s waits are between the following attempts.
- Phone-side behaviour that goes beyond section 5 and is accepted: `connId` keeps increasing across page reloads (remembered per `clientId`); a fresh offer that has not connected after 12 s counts as failed; failed fresh attempts are spaced 0 / 2 / 4 / 8 / 15 s; a hangup and the `room.state` that follows it are merged into one new offer.
- Host behaviour at the edges: `play` with no track loaded starts the first song in the queue, if there is one. `next` with an empty queue ends the current song (`status: "ended"`). The host publishes `playback.state` after every command, changed or not.

**Scoring clarifications (from the Phase 3 agents; no wire change)**

- `pitch.frames.startServerMs` is the moment the first frame's sound reached the phone's microphone, in server time: the phone has already subtracted its own capture delay (the track's reported `latency`, or an estimate) and its processing delay. The host's voice-delay setting is extra compensation on top, for what the phone cannot measure.
- `pitch.frames.rms` is linear amplitude of the frame, 0..1 full scale (not dB), rounded to four decimals.
- When scoring is switched off on the host, the host sends no `score.update` and no `score.final` at all. A phone shows nothing about scores until the first `score.update` of a song.

**v1.1.0** (one type relaxed, older messages stay valid): the three `MicConstraints` fields may be `null`, meaning the browser did not report that setting. A phone must send `null` rather than guess.

## 9. Development ports

| Port | Use |
|---|---|
| 8443 | Real server, HTTPS: API, WebSocket, built frontends |
| 8080 | Real server, plain HTTP: certificate setup page only |
| 8787 / 8788 | Mock hub for the player agent / the mobile agent |
| 5173 / 5174 | Vite dev server for the player / the mobile app |

### v1.2.0 addition: hand-set line starts (`syncedLines`)

`JobRequest` and `RealignRequest` take an optional `syncedLines: [{ text, start }]`
(seconds in stem time, `start >= 0`, in non-decreasing order; anything else is 422).
When present, the lyrics stage keeps every line at its given start and aligns only the
words inside the window from that start to the next line's start (the same path as synced
LRCLIB lines). `lyricsText` is still sent and should equal the lines joined with `\n`.
The editor's "Time the words in each line" sends the working copy's line starts plus the
track's `offsetMs`, i.e. as heard. Absent or `null` changes nothing.
