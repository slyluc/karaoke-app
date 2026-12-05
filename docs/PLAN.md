# Karaoke App — Master Execution Plan

## Context

You want a private, local karaoke app: paste a YouTube link (or upload audio, optionally with lyrics), have AI models split the song into instrumental / lead vocal / backing vocal and time the lyrics word by word, then sing along using phones as wireless microphones — with a slider per stem and a toggle for whether the singers are heard through the speakers.

The project folder `C:\Users\lucq0\Desktop\Karaoke app` is empty and not a git repo, so this is a greenfield build. The PC has a GTX 1060 6GB, 32 GB RAM, Python 3.12, uv, Node 22, ffmpeg and git. yt-dlp and the models are not installed.

This plan splits the build into four domains that subagents build at the same time, held together by contracts that are frozen before any of them starts. No implementation code is written until the plan is approved.

---

## 1. Architecture

```
 Phone browser (Agent D)                      Host browser on the PC (Agent C)
   mic ──WebRTC Opus, direct on the LAN──────▶ Web Audio mixer ──▶ speakers
    │                                            ▲ stems (FLAC) + track.json
    │ WSS: signaling, remote control             │ HTTPS + WSS
    ▼                                            ▼
        FastAPI server (Agent B): REST · WebSocket hub · job queue · TLS · static files
                          │ one pipeline process at a time, NDJSON progress on stdout
                          ▼
        Pipeline CLI (Agent A): yt-dlp → RoFormer → lead/backing split → WhisperX → pitch → FLAC
                          │
                   data/library/<trackId>/   (track.json + stems)
```

**Decisions that shape everything else**

| Decision | Why |
|---|---|
| Phone audio goes peer-to-peer to the host browser; the server only relays signaling | Shortest audio path, and no audio code in Python |
| The karaoke "video" is rendered live in the browser from `track.json` | Instant restyle, lyric fixes and offset changes without re-rendering; MP4 export can come later |
| The pipeline is a CLI that runs each ML stage in its own child process | VRAM is guaranteed free between models; a crash cannot take the server down; stages can resume |
| VRAM management lives entirely in Agent A; queueing lives entirely in Agent B | Clean boundary: B only knows "run one job, read progress, kill on cancel" |
| FastAPI rather than Node | Same language as the pipeline; the server keeps its own light virtualenv |
| Pydantic models are the single source of truth → JSON Schema → TypeScript types | One definition, three consumers, no drift |
| HTTPS from a locally generated root CA, installed once per phone | Phone browsers refuse mic access without HTTPS; nothing leaves the LAN |
| Everything runs locally | Outbound traffic is limited to the YouTube download, a one-time model download, and an opt-in lyrics lookup (LRCLIB, off by default) |

**Stack dictated by this GPU** (from research; milestone A0 confirms it on the real card)

| Item | Choice | Reason |
|---|---|---|
| PyTorch | `torch==2.8.0+cu126`, from the PyTorch cu126 index | cu126 is the only wheel line that still supports GTX 10-series cards, and WhisperX pins torch 2.8. Default installs give a CPU-only or incompatible build |
| Environments | Two inside `pipeline/`: `sep` (audio-separator 0.49.1, SwiftF0) and `lyrics` (WhisperX 3.8.6) | WhisperX's pins are tight and a joint install is untested |
| Vocals / instrumental | `bs_roformer_vocals_resurrection_unwa.ckpt` | First pick; compared against alternatives on real songs in Phase 3 |
| Lead / backing split | `mel_band_roformer_karaoke_becruily.ckpt`, run on the vocal stem | Running on the vocal stem is what yields a separate backing stem |
| Transcription | Whisper `large-v3`, `int8`, batch 4 | Fits in 6 GB; half precision is not usable on this card |
| Word alignment | WhisperX wav2vec2, one lyric line at a time | English and Danish models exist; whole-song alignment in one pass risks running out of memory |
| Pitch | SwiftF0 on the CPU | Fast, and uses no VRAM |
| Download | yt-dlp with `--js-runtimes node` | YouTube extraction now needs a JavaScript runtime; the installed Node 22 qualifies |

Expected processing time is roughly 6–15 minutes for a 4-minute song. This is an estimate: no published GTX 1060 timings exist for these models, so A0 measures it.

---

## 2. Repository layout and ownership

Each agent writes only inside its own directory. `contracts/` is read-only for agents.

| Path | Owner | Contents |
|---|---|---|
| `contracts/` | Orchestrator | Pydantic models, generated JSON Schemas and TS types, typed WS client helper, fixtures, mock hub, `README.md` (the contract spec) |
| `pipeline/` | Agent A | Python package `karaoke_pipeline` + CLI: a light runner project plus the two pinned stage environments (`pipeline/envs/sep`, `pipeline/envs/lyrics`) |
| `server/` | Agent B | FastAPI app `karaoke_server`, own uv project |
| `web/player/` | Agent C | Vite + React + TypeScript host app |
| `web/mobile/` | Agent D | Vite + React + TypeScript phone app |
| `handoffs/` | All agents (one file each per milestone) | Handoff JSON reports (section 7) |
| `docs/PLAN.md` | Orchestrator | Copy of this plan, so subagents can read it |
| `scripts/` | Orchestrator | `setup.ps1`, `run.ps1` |
| `data/` | Runtime, git-ignored | `library/`, `models/`, `certs/`, `uploads/`, `karaoke.db` |

Note for all agents: the project path contains a space (`Karaoke app`), so every subprocess call and script must quote paths.

---

## 3. Contracts (the glue)

Phase 0 turns everything in this section into `contracts/` files. After the freeze, changes go through a change request in a handoff report, never a direct edit.

### 3.1 Track document (`track.json`, also the body of `GET /api/tracks/{id}`)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "track.schema.json",
  "type": "object",
  "required": ["schemaVersion", "id", "title", "durationSec", "source", "audio", "lyrics", "createdAt"],
  "properties": {
    "schemaVersion": { "const": 1 },
    "id":          { "type": "string", "pattern": "^trk_[0-9a-z]{12}$" },
    "title":       { "type": "string" },
    "artist":      { "type": ["string", "null"] },
    "durationSec": { "type": "number", "exclusiveMinimum": 0 },
    "language":    { "type": ["string", "null"], "description": "ISO 639-1, e.g. en, da" },
    "createdAt":   { "type": "string", "format": "date-time" },
    "thumbnail":   { "type": ["string", "null"], "description": "path relative to the track directory" },
    "source": {
      "type": "object", "required": ["kind"],
      "properties": {
        "kind":     { "enum": ["youtube", "upload"] },
        "url":      { "type": ["string", "null"] },
        "videoId":  { "type": ["string", "null"] },
        "filename": { "type": ["string", "null"] }
      }
    },
    "audio": {
      "type": "object", "required": ["sampleRate", "channels", "stems"],
      "properties": {
        "sampleRate":   { "const": 44100 },
        "channels":     { "const": 2 },
        "loudnessLufs": { "type": ["number", "null"], "description": "integrated loudness of the original mix" },
        "stems": {
          "type": "object", "required": ["instrumental", "lead", "backing"],
          "properties": {
            "instrumental": { "$ref": "#/$defs/stem" },
            "lead":         { "$ref": "#/$defs/stem" },
            "backing":      { "oneOf": [{ "$ref": "#/$defs/stem" }, { "type": "null" }] }
          }
        }
      }
    },
    "lyrics": {
      "type": "object", "required": ["status", "source", "revision", "offsetMs", "lines"],
      "properties": {
        "status":   { "enum": ["aligned", "needs_review", "none"] },
        "source":   { "enum": ["provided", "lrclib", "transcribed", "none"] },
        "revision": { "type": "integer", "minimum": 0, "description": "incremented on every edit" },
        "offsetMs": { "type": "integer", "description": "user-set global shift applied at render time" },
        "lines":    { "type": "array", "items": { "$ref": "#/$defs/line" } }
      }
    },
    "pitch": {
      "oneOf": [
        { "type": "null" },
        { "type": "object", "required": ["path", "hopMs"],
          "properties": { "path": { "type": "string" }, "hopMs": { "type": "number" } } }
      ]
    },
    "pipeline": {
      "type": "object",
      "properties": {
        "models":   { "type": "object", "description": "stage -> model name actually used" },
        "stageSec": { "type": "object", "description": "stage -> seconds taken" },
        "warnings": { "type": "array", "items": { "type": "string" } }
      }
    }
  },
  "$defs": {
    "stem": {
      "type": "object", "required": ["path", "format"],
      "properties": { "path": { "type": "string" }, "format": { "const": "flac" }, "peakDb": { "type": "number" } }
    },
    "word": {
      "type": "object", "required": ["text", "start", "end"],
      "properties": {
        "text": { "type": "string" }, "start": { "type": "number" }, "end": { "type": "number" },
        "confidence": { "type": ["number", "null"], "minimum": 0, "maximum": 1 }
      }
    },
    "line": {
      "type": "object", "required": ["id", "start", "end", "text", "words"],
      "properties": {
        "id": { "type": "string" }, "start": { "type": "number" }, "end": { "type": "number" },
        "text": { "type": "string" },
        "words": { "type": "array", "items": { "$ref": "#/$defs/word" } }
      }
    }
  }
}
```

Rules the schema cannot express (checked by a shared validator in `contracts/`):

- All times are seconds from the start of the stems. All stems have identical length and are sample-aligned.
- Words are sorted and do not overlap; `line.start` equals the first word's start, `line.end` the last word's end.
- `instrumental + lead + backing` reconstructs the original mix. When `backing` is `null`, `lead` holds all vocals.
- Stem paths are relative to the track directory and served at `/media/{trackId}/{path}` with HTTP Range support.
- `pitch.json` is `{ "hopMs": 16, "f0": [..] }` with fundamental frequency in Hz per hop, `0` meaning unvoiced. Consumers read `hopMs` rather than assuming it.

### 3.2 Job, pipeline events and error codes

```json
{
  "id": "job_8f3k2m1q9x0a",
  "status": "queued | running | completed | failed | cancelled",
  "stage": "ingest | separate | split_vocals | lyrics | pitch | finalize | null",
  "progress": 0.42,
  "request": {
    "source": { "kind": "youtube", "url": "https://..." },
    "lyricsText": null,
    "language": null,
    "options": { "splitBacking": true, "pitch": true, "useLrclib": false }
  },
  "trackId": null,
  "error": null,
  "createdAt": "2026-12-05T19:00:00Z",
  "updatedAt": "2026-12-05T19:01:10Z"
}
```

**Pipeline CLI contract (Agent A ↔ Agent B).** B runs one command per job and reads one JSON object per line from stdout. stderr is free-form log text. Exit code 0 means the final `done` was emitted.

```
uv run --project pipeline python -m karaoke_pipeline run --request "<request.json>" --workdir "<data/library/trk_x>"
uv run --project pipeline python -m karaoke_pipeline doctor      # environment report as JSON
```

```json
{ "event": "stage_start", "stage": "separate", "index": 2, "count": 6 }
{ "event": "progress",    "stage": "separate", "progress": 0.35, "message": "chunk 7 of 20" }
{ "event": "warning",     "stage": "separate", "code": "VRAM_FALLBACK", "message": "segment size reduced" }
{ "event": "stage_done",  "stage": "separate", "seconds": 142.8 }
{ "event": "done",        "trackId": "trk_8f3k2m1q9x0a", "manifest": "track.json" }
{ "event": "error",       "stage": "separate", "code": "GPU_OOM", "message": "…", "retryable": true }
```

Error codes (shared enum): `INVALID_URL`, `VIDEO_UNAVAILABLE`, `DOWNLOAD_FAILED`, `TOO_LONG`, `UNSUPPORTED_MEDIA`, `GPU_UNAVAILABLE`, `GPU_OOM`, `MODEL_DOWNLOAD_FAILED`, `NO_VOCALS_DETECTED`, `ALIGNMENT_FAILED`, `DISK_FULL`, `CANCELLED`, `INTERNAL`.

Degradable failures become warnings, not errors: backing split fails → `backing: null`; alignment fails → `lyrics.status: "needs_review"` or `"none"`; pitch fails → `pitch: null`. The track is still playable.

### 3.3 REST API (served by Agent B)

| Method and path | Purpose |
|---|---|
| `POST /api/uploads` (multipart) | Upload an audio file → `{ uploadId }` |
| `POST /api/jobs` | Body = `request` from 3.2 → `202` with the job. Same YouTube `videoId` as an existing track returns that track instead |
| `GET /api/jobs`, `GET /api/jobs/{id}` | List / read jobs |
| `DELETE /api/jobs/{id}` | Cancel (kills the pipeline process tree) |
| `POST /api/jobs/{id}/retry` | Re-queue; completed stages are reused |
| `GET /api/tracks`, `GET /api/tracks/{id}` | List (summary) / full track document |
| `PUT /api/tracks/{id}/lyrics` | Replace lyrics (editor); bumps `revision`, keeps a backup of the original |
| `POST /api/tracks/{id}/realign` | Re-run only the lyrics stage with new text |
| `DELETE /api/tracks/{id}` | Remove track and files |
| `GET /media/{trackId}/{path}` | Stems, thumbnail, pitch (Range supported) |
| `GET /api/session` | `{ joinUrl, setupUrl, qrSvg, lanIp, port, token }` |
| `GET /api/health` | Versions, GPU state, free disk |

Errors use one shape everywhere: `{ "error": { "code": "…", "message": "…", "details": {} } }`.

### 3.4 WebSocket hub (`/ws?role=host|phone&t=<token>&name=<name>&clientId=<id>`)

One envelope for every message. The server stamps `from` and `ts`, so clients cannot spoof each other.

```json
{ "v": 1, "type": "playback.state", "ts": 1765000000000, "from": "cli_ab12", "to": null, "payload": {} }
```

`to` is a `clientId`, `"host"`, or `null` for broadcast. Exactly one host; up to four phone microphones (further phones can still act as remotes).

| Type | Direction | Payload |
|---|---|---|
| `hello` | server → client | `{ clientId, role, serverMs, iceServers: [], room }` |
| `room.state` | server → all | `{ hostConnected, phones: [{ clientId, name, color, mic: "off\|connecting\|live\|muted\|score_only" }] }` |
| `time.ping` / `time.pong` | client ↔ server | `{ t0 }` / `{ t0, serverMs }` — clock offset for lyric sync on phones |
| `job.progress` | server → all | `{ jobId, stage, index, count, progress, message }` |
| `job.completed` / `job.failed` | server → all | `{ jobId, trackId }` / `{ jobId, error }` |
| `playback.state` | host → all (cached by server) | see below |
| `playback.command` | phone → host | `{ action: "play\|pause\|seek\|restart\|next\|stop", positionSec? }` |
| `mixer.state` | host → all (cached) | see below |
| `mixer.command` | phone → host | `{ path: "stems.backing", value: 0.4 }` |
| `queue.state` | server → all | `{ items: [{ queueId, trackId, title, requestedBy }] }` |
| `queue.command` | any → server | `{ action: "add\|remove\|move\|clear", trackId?, queueId?, toIndex? }` |
| `mic.state` | phone → all | `{ enabled, muted, constraints: { echoCancellation, noiseSuppression, autoGainControl } }` |
| `mic.level` | host → that phone, 5 Hz | `{ rms, peak, clipping, latencyMs }` — proves the host hears them |
| `mic.panic` | any → host | `{}` — mute every microphone immediately |
| `pitch.frames` | phone → host, about 5 per second | `{ startServerMs, hopMs: 20, f0: [..], rms: [..] }` — pitch detected on the phone, `0` = unvoiced |
| `rtc.offer` / `rtc.answer` / `rtc.ice` / `rtc.hangup` | relayed phone ↔ host | see 3.5 |
| `score.update` / `score.final` | host → all | see below |
| `error` | server → client | `{ code, message, replyTo? }` |

The host is the single authority for playback and mixer state. Phones send commands; the host applies them and broadcasts the new state. The server caches the last `playback.state`, `mixer.state` and `queue.state` and replays them to anyone who joins or reconnects.

```json
{ "type": "playback.state", "payload": {
    "trackId": "trk_8f3k2m1q9x0a", "status": "idle | loading | playing | paused | ended",
    "positionSec": 42.18, "atServerMs": 1765000000000, "rate": 1.0, "lyricsRevision": 3 } }
```

Sent on every change and once per second while playing. A client derives the live position as `positionSec + (serverNow − atServerMs) / 1000 × rate`.

```json
{ "type": "mixer.state", "payload": {
    "stems": { "instrumental": 1.0, "lead": 0.0, "backing": 0.6 },
    "master": 0.9,
    "micMonitor": true,
    "micMaster": 0.8,
    "mics": { "cli_ab12": { "gain": 1.0, "muted": false, "reverb": 0.2 } } } }
```

`micMonitor: false` is the "voices not played on top" mode: microphones still feed scoring and level meters, but nothing reaches the speakers.

Scoring does not depend on the audio stream. Each phone detects pitch locally and sends `pitch.frames` stamped with server-synced time; the host maps them onto the song position and compares against the track's `pitch.json`. This makes scores independent of audio delay, and a phone whose audio connection fails drops to `score_only` instead of being useless.

```json
{ "type": "score.update", "payload": {
    "trackId": "trk_8f3k2m1q9x0a", "clientId": "cli_ab12", "lineId": "l14",
    "linePct": 0.82, "points": 820, "total": 10450, "streak": 3 } }

{ "type": "score.final", "payload": {
    "trackId": "trk_8f3k2m1q9x0a",
    "results": [{ "clientId": "cli_ab12", "name": "Sam", "total": 18200, "accuracyPct": 0.76, "rank": 1 }] } }
```

### 3.5 WebRTC signaling handshake

```
Phone                          Server (hub)                         Host
  │── WS connect role=phone ──────▶│
  │◀── hello {clientId, iceServers:[]} ─│── room.state (phone joined) ───▶│
  │  user taps "Enable mic" → getUserMedia
  │── rtc.offer {connId, sdp} ────▶│── rtc.offer {from, connId, sdp} ───▶│
  │◀── rtc.answer {connId, sdp} ───│◀── rtc.answer {to, connId, sdp} ────│
  │◀──────── rtc.ice {connId, candidate | null}, trickled both ways ─────▶│
  │════════════ DTLS-SRTP, one mono Opus track, direct on the LAN ═══════▶│
  │◀── mic.level ──────────────────│◀─────────────────────────────────────│
```

- The phone always offers (it owns the media); the host always answers. One peer connection per phone.
- `connId` increments on every attempt; both sides drop `rtc.*` messages carrying a stale `connId`.
- No STUN or TURN: `iceServers` is empty and only LAN host candidates are used.
- The phone calls `getUserMedia` once, before creating the peer connection, so its ICE candidates carry its real LAN address. The connection must not depend on mDNS (`.local`) names resolving: Android Chrome has been observed failing to resolve desktop Chrome's.
- Backstop: when the host is connected from the server's own machine, the hub rewrites `.local` hostnames in host → phone candidates to the server's LAN IP. This is an untested inference and is validated with real phones in Phase 2.
- Low-delay Opus: `a=ptime:10` is added to the answer the phone applies (`minptime` alone has no effect), with `usedtx=0; stereo=0`. Success is confirmed by about 100 packets per second in `getStats`.
- The host attaches every remote stream to a muted `<audio>` element as well as to Web Audio (a long-standing Chrome quirk otherwise leaves the stream silent), and leaves `jitterBufferTarget` unset: Chrome treats it as a minimum, so setting it cannot lower the delay.
- Recovery: ICE `disconnected` for more than 3 s, or `failed` → the phone re-offers with `iceRestart: true` (up to 3 times, 1 s / 2 s / 4 s apart) → then `rtc.hangup` and a fresh connection.
- `rtc.hangup { connId, reason }` from either side tears down. When a WebSocket closes, the server sends `rtc.hangup` on that client's behalf.
- A fifth microphone gets `error { code: "ROOM_FULL" }`.

---

## 4. Subagent scopes

Each milestone ends with a handoff report (section 7). "Done when" lists are the acceptance criteria.

### Agent A — ML pipeline (`pipeline/`)

Stages, each in its own child process, strictly one at a time:

1. **ingest** — yt-dlp (`--js-runtimes node`, `--no-playlist`) or uploaded file → 44.1 kHz stereo WAV, title/artist/thumbnail. Rejects playlists, live streams and anything over 10 minutes (configurable). yt-dlp is installed and updated separately from the ML environments, and its package provenance is checked against the official GitHub release before it is pinned.
2. **separate** (`sep` env) — RoFormer vocals/instrumental model.
3. **split_vocals** (`sep` env) — karaoke RoFormer on the vocal stem → lead + backing.
4. **lyrics** (`lyrics` env) — the words come from pasted lyrics, from LRCLIB when opted in, or from Whisper transcription of the lead stem. Timing is always done per line:
   - LRCLIB synced lines → use their timestamps as padded windows and align the words inside each.
   - Pasted lyrics → transcribe, match the transcript to the pasted lines to get rough windows, then align the pasted text per window. Lines that cannot be anchored are interpolated and flagged.
   - Fallback when matching fails: `ctc-forced-aligner`, which chunks long audio itself.
   - Output is lines → words with start/end/confidence. Low-confidence results set `status: "needs_review"`.
5. **pitch** (`sep` env, CPU) — SwiftF0 contour of the lead vocal, for scoring.
6. **finalize** — FLAC stems, loudness measurement, reconstruction check, schema-validated `track.json` written atomically.

VRAM rules:

- Before each GPU stage, read free VRAM; wait or warn if the desktop and browser have left too little.
- Full precision only: autocast and fp16 stay off, since half-precision throughput on this card is a small fraction of full precision.
- RoFormer: `mdxc_overlap=2` (the library default now makes 4–6 times more passes) and the model's own segment size to start with.
- Out-of-memory ladder: audio-separator has no OOM handling of its own, so the runner detects the failed stage process and retries with `mdxc_segment_size` 512, then 256 (with the override flag), then a smaller model, then the CPU. Whisper steps down batch 4 → 1 → a smaller model. Every step down is a `warning` event and is recorded in `pipeline.warnings`.
- Child processes run at below-normal priority so a song that is playing does not stutter.
- Each stage writes a completion marker keyed on its inputs, so `run` resumes where it stopped.
- After the first run, model downloads are switched off (`HF_HUB_OFFLINE=1`) and nothing auto-upgrades: this GPU's PyTorch line and driver branch are both end-of-line, so the pinned versions are permanent.

Milestones:

- [ ] **A0 (gate)** — pinned environments on the cu126 index, `doctor` command that fails loudly unless `sm_61` is in `torch.cuda.get_arch_list()` and the cuDNN DLLs load. Run separation and transcription on a 30-second clip on the real GPU; report VRAM peak and speed. Confirms model choices before anything else is built.
- [ ] A1 — ingest
- [ ] A2 — separate + split_vocals with the OOM ladder
- [ ] A3 — lyrics, all three modes
- [ ] A4 — finalize + pitch
- [ ] A5 — `run`: stage processes, NDJSON events, resume, clean cancellation

Done when: `run` on the fixture audio produces a `track.json` that passes the contract validator; stems are equal length and the reconstruction check is within tolerance; VRAM peak stays under budget on the 1060; a forced-OOM test hook exercises the fallback ladder; cancelling mid-stage leaves no half-written manifest.

### Agent B — Backend / orchestrator (`server/`)

- [ ] B1 — FastAPI skeleton, config, data directory, SQLite (jobs, queue, settings)
- [ ] B2 — REST from 3.3, uploads, media with Range support
- [ ] B3 — Job runner: single worker, spawns the pipeline CLI, turns NDJSON into `job.*` events, cancels by killing the process tree, recovers jobs left "running" after a restart, de-duplicates by `videoId`
- [ ] B4 — WebSocket hub: roles, join token, relay rules from 3.4, cached state replay, heartbeat, time sync, `.local` candidate rewrite from 3.5
- [ ] B5 — Local HTTPS: root CA + leaf certificate covering every LAN IP (as IP-type SANs) and the hostname, leaf regenerated when the IP changes (CA stays, so phones never reinstall), plain-HTTP setup page with per-platform install steps, QR codes. The leaf must satisfy Apple's rules: SAN present, serverAuth usage, SHA-256, RSA 2048 or larger, valid for 825 days or less. The setup page recommends a DHCP reservation for the PC, since its IP is inside the certificate
- [ ] B6 — Serves the built frontends (`/` player, `/m/` mobile); `scripts/run.ps1`

Done when: tests pass against a fake pipeline script (canned NDJSON: success, failure, hang, crash); relay tests with one host and three phones pass, including spoofed `from` and stale `connId`; every REST response validates against the schemas; the generated certificate carries the right SANs.

### Agent C — Frontend player (`web/player/`)

- [ ] C1 — App shell, typed WS client, library and "add song" UI with live job progress and errors
- [ ] C2 — Audio engine: decode stems, start all stems on the same audio-clock instant, play/pause/seek, per-stem gains, master limiter
- [ ] C3 — Lyric renderer: word-by-word wipe, next line preview, countdown before entries, instrumental-break indicator, global offset control. The lyric clock is the audio clock minus output latency
- [ ] C4 — Microphone ingestion: WebRTC answerer, muted `<audio>` sink per stream, per-mic chain (high-pass → gate → gain → reverb send), `micMonitor` toggle, level meters, latency readout from `jitterBufferDelay / jitterBufferEmittedCount`
- [ ] C5 — Feedback guard: howl detection → automatic notch or duck, hard limiter on the mic bus, one-tap panic mute
- [ ] C6 — Queue, join overlay with QR, handling of remote commands
- [ ] C7 (phase 3) — Lyric editor (fix words, tap-to-retime, nudge); scoring engine that consumes `pitch.frames` and emits `score.*`

Done when: the fixture track plays with three stems in sync and the sliders work; highlights match the fixture's word times (the fixture has a click on each word start); a two-tab test with Chrome's fake microphone shows mic audio mixed in and toggled by `micMonitor`; unit tests cover transport maths and lyric lookup.

### Agent D — Mobile client (`web/mobile/`)

- [ ] D1 — Join flow: token from the QR URL, name entry, reconnect with the same `clientId`
- [ ] D2 — Microphone: permission UX, a single `getUserMedia` call made before the peer connection (a second call mutes the first track on iOS), processing constraints off as plain values (not `exact`), WebRTC offerer, Opus low-delay settings, ICE restart, clear error states (permission denied, not HTTPS, unsupported in-app browser; iPhones are steered to Safari)
- [ ] D3 — Live UI: level meter driven by `mic.level`, mute, gain, processing toggles that show what `track.getSettings()` actually reports (Safari honours only the echo-cancellation switch)
- [ ] D4 — Remote control: transport, stem sliders, monitor toggle, queue, add a song by link, panic button
- [ ] D5 — Resilience: screen wake lock, backgrounding and phone-call interruptions, Wi-Fi drops, host reloads
- [ ] D6 (phase 3) — Pitch-detection worklet emitting `pitch.frames`, `score_only` fallback, current-line teleprompter and score display

Done when: every flow works against the mock hub in a desktop tab with a fake microphone; each error state is reachable through a test hook; the layout holds at 360 px width; the page never plays audio (so the phone cannot echo).

---

## 5. Edge cases and mitigations

| Risk | Mitigation | Owner |
|---|---|---|
| Models exceed 6 GB VRAM | One model loaded at a time in a fresh process; OOM ladder; CPU fallback; A0 gate measures before building | A |
| Wrong PyTorch build installed (the default is CPU-only or lacks GTX 10-series support) | Explicit cu126 index in both environments; `doctor` checks for `sm_61` and reports a mismatch in plain words; no auto-upgrades | A |
| WhisperX cannot find the cuDNN libraries on Windows | Runner adds PyTorch's own library folder to `PATH` for the lyrics stage; checked by `doctor` | A |
| Whisper mishears sung words | Transcribe the isolated lead stem with an explicit language; `needs_review` flag; lyric editor | A, C |
| Processing a song while another is playing causes stutter | Below-normal process priority; setting to hold processing during playback | A, B |
| yt-dlp breaks when YouTube changes | Mapped error codes, one-command updater in `scripts/`, upload path always works | A |
| Transcribed lyrics are wrong | `needs_review` status, lyric editor, re-align with pasted text, opt-in LRCLIB | A, C |
| Microphone delay: expect about 80–150 ms mouth to speaker (an estimate; no published phone measurements exist), worse on weak Android phones or a TV without game mode | Direct peer connection, 10 ms Opus frames, measured delay shown on screen, wired speakers and TV game mode recommended. If the measured delay disappoints, Phase 3 tries raw audio over an unordered data channel with our own small buffer | C, D |
| Feedback howl from phones near the speakers. The phone's echo cancellation cannot help, because the phone is not the device playing the sound | Host-side high-pass, gate, limiter, howl detection with notch filters or ducking, conservative default monitor gain, panic mute | C |
| Phone and PC cannot find each other (`.local` names not resolving) | Phone captures before connecting so it advertises its real address; hub rewrites the host's `.local` candidates; `score_only` fallback | B, D |
| iPhone quirks: capture stops when locked or backgrounded, starting capture can change the audio route | Wake lock re-requested on return, `mute`/`visibilitychange` handling with re-acquire, one capture call only, Safari only | D |
| Phone cannot reach the PC | Setup page explains router "client isolation" and the Windows firewall rule; health check in the join flow | B, D |
| Certificate not trusted on a phone | Setup page with per-platform steps; the app page detects an insecure context and links back to setup | B, D |
| Phone locks or backgrounds mid-song | Wake lock; detect track mute/visibility and show "tap to resume"; automatic re-offer | D |
| Host page reloads mid-session | Server replays cached state; phones re-offer automatically | B, C, D |
| Server restarts mid-job | Job marked failed-retryable at boot; completed stages reused on retry | B |
| Disk fills up | Free-space check before a job; `DISK_FULL` error; delete track from the library UI | A, B |
| Uninvited devices on the LAN | Random join token in the QR URL, rotated at server start; server binds to the LAN only | B |

---

## 6. Phases and execution order

### Phase 0 — Foundations **[BLOCKING — orchestrator, before any subagent starts]**

- [ ] `git init`, `.gitignore`, directory skeleton, `docs/PLAN.md`
- [ ] `contracts/`: Pydantic models for everything in section 3 → generated JSON Schemas → generated TS types
- [ ] `contracts/README.md`: relay rules, invariants, error codes
- [ ] Shared validator for the track rules the schema cannot express
- [ ] Typed WS client helper (envelope, reconnect) used by both frontends
- [ ] Fixtures: a synthetic demo track (generated tones with a click on every word start, placeholder lyrics), sample payload for every WS event, canned pipeline NDJSON runs
- [ ] Mock hub: serves the fixtures and relays WS messages per 3.4, on `http://localhost`, so C and D can work with no real backend
- [ ] **Contract freeze** — tag `contracts-v1.0.0`

### Phase 1 — Parallel build **[PARALLEL — four subagents at once]**

- [ ] Agent A: A0 → A5 (A0 is a gate: its measurements are reviewed before A2 onwards)
- [ ] Agent B: B1 → B6 (against the fake pipeline)
- [ ] Agent C: C1 → C6 (against the mock hub and fixtures)
- [ ] Agent D: D1 → D5 (against the mock hub)

No agent depends on another agent's code in this phase — only on `contracts/`.

### Phase 2 — Integration **[BLOCKING — orchestrator]**

- [ ] Review the four handoffs; resolve contract change requests in one batch
- [ ] Real server + real pipeline: process one YouTube link and one uploaded file end to end
- [ ] Real server + built player: play the real track
- [ ] Real phones over HTTPS: certificate install on one iPhone and one Android, mic through the speakers
- [ ] Confirm the connection forms from both phone types without relying on `.local` names, and that Opus runs at about 100 packets per second
- [ ] Measure mouth-to-speaker delay and tune buffer settings
- [ ] `scripts/setup.ps1` and `scripts/run.ps1` work from a clean checkout

### Phase 3 — Hardening and extras **[PARALLEL again]**

- [ ] Agent A: quality tuning from real songs, model fallbacks, Danish alignment check
- [ ] Agent B: restart/crash recovery polish, library management
- [ ] Agent C: C7 (lyric editor, scoring), visual polish
- [ ] Agent D: D6 (phone pitch detection, teleprompter, scores)
- [ ] Optional, only if the Phase 2 delay measurement disappoints: Agents C and D trial raw audio over an unordered, no-retransmit data channel (same signaling, no contract change)

### Phase 4 — Acceptance **[BLOCKING — orchestrator with you]**

- [ ] The full checklist in section 8, on your hardware with your phones

---

## 7. Subagent handoff protocol

Every milestone ends with a file `handoffs/<agent>-<milestone>.json`. The orchestrator reads only these, then checks the claims against the code.

```json
{
  "handoffVersion": 1,
  "agent": "A",
  "module": "pipeline",
  "milestone": "A2",
  "status": "complete | partial | blocked",
  "contractsVersion": "1.0.0",
  "summary": "Two or three sentences: what now works.",
  "deliverables": [
    { "path": "pipeline/karaoke_pipeline/stages/separate.py", "description": "Vocal/instrumental separation stage" }
  ],
  "entrypoints": [
    { "kind": "cli | http | ws | page", "name": "run", "invoke": "uv run --project pipeline python -m karaoke_pipeline run …", "description": "Full pipeline" }
  ],
  "exposed": {
    "http": [{ "method": "GET", "path": "/api/tracks", "response": "TrackSummary[]" }],
    "wsEmits": ["job.progress"],
    "wsConsumes": ["queue.command"],
    "cli": ["run", "doctor"]
  },
  "dependencies": {
    "runtime": ["package==version"],
    "system": ["ffmpeg on PATH", "NVIDIA driver"],
    "modules": ["contracts>=1.0.0"],
    "env": ["KARAOKE_DATA_DIR"]
  },
  "verification": [
    { "check": "Track manifest validates", "command": "…", "result": "pass | fail | not_run", "evidence": "one line of real output" }
  ],
  "measurements": { "vramPeakMb": null, "secondsPerSongMinute": null },
  "contractDeviations": [],
  "contractChangeRequests": [
    { "schema": "track", "change": "…", "reason": "…", "impact": "which agents are affected" }
  ],
  "knownIssues": [{ "severity": "low | medium | high", "description": "…", "workaround": "…" }],
  "unverified": ["anything assumed but not actually run"],
  "filesTouchedOutsideDomain": [],
  "nextSteps": ["…"]
}
```

Rules:

- `result: "pass"` requires `evidence` copied from a real run. Anything not run is `not_run` and repeated under `unverified`.
- `filesTouchedOutsideDomain` must be empty. If an agent needs a contract change it files a request and keeps working against the current contract.
- `status: "blocked"` must name what is needed and from whom in `nextSteps`.

---

## 8. Verification

Contract level:

- Every fixture, every REST response and every pipeline manifest validates against the generated schemas (run from `contracts/`).

Per module (before integration):

- A: `run` on fixture audio; forced-OOM hook; cancel mid-stage; `doctor` on this PC.
- B: test suite against the fake pipeline; multi-client relay tests.
- C: fixture playback and two-tab microphone test in the built-in browser pane.
- D: all flows against the mock hub with a fake microphone.

End to end (Phase 2 and Phase 4, on your hardware):

1. Paste a YouTube link → progress shows every stage → track appears in the library.
2. Upload a file with pasted lyrics → word highlights line up with the singing.
3. Move the lead, backing and instrumental sliders during playback → each stem responds independently and stays in sync.
4. Scan the QR code with an iPhone and an Android phone → both microphones are heard; toggle "voices on top" off → voices stop, level meters and scores continue.
5. Hold a phone next to the speaker → the feedback guard reacts; panic mute works from a phone.
6. Lock a phone, drop Wi-Fi, reload the host page → each recovers without restarting the server.
7. Queue a second song while the first plays → playback does not stutter.
8. Record measured VRAM peak, seconds of processing per minute of song, and mouth-to-speaker delay.

---

## 9. What is verified and what is still an assumption

Verified against current sources during planning:

- Only PyTorch cu126 wheels still support this GPU; driver 582.53 is sufficient for them.
- The model filenames in section 1 exist in audio-separator 0.49.1; WhisperX 3.8.6 pins torch 2.8.
- yt-dlp needs a JavaScript runtime for YouTube, and Node 22 is accepted.
- Phone echo cancellation cannot prevent room feedback; a locally installed root CA is the dependable way to get microphone access on phones, with the certificate rules listed in B5.

Assumptions that the plan tests before relying on them:

- VRAM use and processing time on the GTX 1060 (A0).
- Which separation and karaoke models sound best on your songs (Phase 3 comparison).
- Mouth-to-speaker delay of 80–150 ms, and that 10 ms Opus frames are honoured by both phone browsers (Phase 2).
- That an iPhone connects to desktop Chrome without `.local` name resolution, and that the hub's candidate rewrite works (Phase 2).
- That the two tight Python environments install cleanly on Windows (A0).

Outbound network use, all optional except the first two: YouTube downloads, a one-time model download, and LRCLIB lyric lookups (off by default; sends only artist, title and duration under a generic client name).
