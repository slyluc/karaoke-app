# Agent B — Server (`server/`)

Read `docs/briefs/COMMON.md` first. Your letter is **B**.

## Goal

A FastAPI server that is the hub of the app: REST API, WebSocket hub, a one-at-a-time job queue that runs the pipeline CLI, local HTTPS so phones may use their microphones, and static hosting of the two frontends. It runs on one Windows PC on a home network.

You implement `contracts/README.md` sections 2 (the server side of the pipeline contract), 3 (REST), 4 (WebSocket hub) and the access rule. `contracts/karaoke_contracts/mock_hub.py` shows the expected behaviour of every endpoint in miniature — use it as a reference, not as your implementation.

## Building blocks you must reuse

- `karaoke_contracts.hub.Hub` — wrap it; do not write another router. Give it `lan_ip`, a `track_lookup`, a persisted `queue` and an `on_queue_changed` callback, and pass `is_loopback=True` for local connections. Use `hub.broadcast(...)` for `job.*` and `tracks.changed`, and `hub.cached("playback.state")` to know whether a song is playing.
- `karaoke_contracts.fake_pipeline` — your stand-in for the real pipeline in every test. The pipeline command comes from configuration (for example `KARAOKE_PIPELINE_CMD`); the default is the real one from the contract.
- `karaoke_contracts.validate.validate_track` — check a track directory before adding it to the library.
- All bodies are the contract models; serialise with `to_json_dict()`.

## Design decisions already made

- **Two listeners.**
  - **HTTPS on 8443**, all interfaces: API, WebSocket, media and both frontends, for phones.
  - **Plain HTTP on 8080**, all interfaces: to non-local clients it serves *only* the certificate setup page and the CA download. To local clients it serves the whole app, so the host opens `http://localhost:8080/` — a secure context with no certificate warning.
- **Access rule**: exactly as in `contracts/README.md` section 3. "Local" means loopback or any of this machine's own addresses. Room token: random, new at every start, accepted as `X-Karaoke-Token` or `?t=`.
- **Data directory**: `<project>/data` by default, overridable with `KARAOKE_DATA_DIR`. `library/<trackId>/` holds tracks (the filesystem is the source of truth for tracks: scan at start-up, keep an in-memory index). SQLite (`karaoke.db`) holds jobs, the queue and settings. `uploads/`, `certs/`, `models/` live there too.
- **Certificates** (the `cryptography` package): a root CA created once and kept; a leaf certificate re-issued whenever the set of local addresses changes, so phones never need to reinstall the CA. The leaf must have: SANs for `localhost`, `127.0.0.1`, the hostname and every local IPv4 address (IP-type SANs for addresses), serverAuth extended key usage, SHA-256, RSA 2048 or larger, and a validity of 825 days or less. `KARAOKE_LAN_IP` overrides address detection.
- **Setup page** (`/setup` on 8080): plain-language steps to trust the CA on iPhone (open the link in Safari → install the downloaded profile in Settings → Settings › General › About › Certificate Trust Settings → enable full trust) and on Android (Settings › Security & privacy › More security settings › Encryption & credentials › Install a certificate › CA certificate; a screen lock is required), then a link/QR to the join URL. Also mention: phones and PC must be on the same Wi-Fi, guest networks and "client isolation" block the connection, and a DHCP reservation for the PC keeps the address stable. Offer the CA as both `.pem` and `.crt`.
- **Never change the system.** No firewall rules, no trust-store changes. If a firewall rule is needed, ship a small script the user can run themselves (for example `server/tools/allow-firewall.ps1`) plus instructions, and do not run it.

## Job runner

- One worker; jobs run strictly one after another. State machine and broadcasts as in the contract (`job.updated` / `job.progress` / `job.completed` / `job.failed`, `tracks.changed`).
- Start the pipeline with `asyncio` subprocesses (Windows Proactor loop), read stdout line by line with `parse_pipeline_event`, ignore and log non-JSON lines, keep the last ~50 stderr lines and put them in `error.details.log` when a job fails.
- `Job.progress` is overall progress: `((index - 1) + stageProgress) / count`.
- Cancel = kill the whole process tree (the pipeline spawns children). No output for a configurable time (default 20 minutes) = hung: kill it and fail the job with `INTERNAL`, retryable.
- No terminal event, or an exit code other than 0/1, = crash: `INTERNAL`, retryable.
- On start-up, any job still marked `running` or `queued` from a previous run: `running` becomes failed-and-retryable, `queued` is queued again.
- Retry reuses the same track id and work directory so finished stages are skipped.
- De-duplication: extract the 11-character video id from the usual YouTube URL forms. An existing track with that `source.videoId` → `200 existingTrackId`. A queued or running job for it → `202` with that job.
- After a successful run: validate the directory, add it to the library, broadcast, and delete its `work/` folder.
- Setting `holdProcessingDuringPlayback`: when on, do not *start* a job while `playback.state.status` is `playing`.
- Check free disk space before starting a job (`DISK_FULL`).
- Lyrics edits (`PUT .../lyrics`): reject with `409` when `baseRevision` is stale or a job is active on that track; keep the first version as `lyrics.original.json`; write `track.json` atomically; bump `revision`.

## Milestones

- [ ] **B1** — uv project, configuration, data directory, SQLite, app factory, `/api/health`, `/api/settings`.
- [ ] **B2** — library and REST: uploads, tracks, media with `Range`, lyrics edit, delete, error shape and status codes.
- [ ] **B3** — job runner as above, including re-align and retry.
- [ ] **B4** — WebSocket endpoint around `Hub`: access rule, close codes (4400 bad parameters, 4401 unauthorised), queue persistence, job and library broadcasts, clean shutdown.
- [ ] **B5** — certificates, the two listeners, the setup page, `/api/session` with real QR codes (`segno`), LAN address detection.
- [ ] **B6** — static hosting: `web/player/dist` at `/`, `web/mobile/dist` at `/m/` (paths configurable; a friendly placeholder page when a build is missing; single-page-app fallback), and one start command documented in `server/README.md`.

## Done when

- The test suite passes, using the fake pipeline for: success, failure, fallback warning, hang (cancel and idle timeout), crash, restart recovery, retry, de-duplication.
- WebSocket tests with one host and three phones pass through the real endpoint, including: token required for non-local clients, `role=host` refused for non-local clients, spoofed `from` ignored, queue survives a server restart.
- Every REST response in the tests validates against the contract models.
- A test inspects the generated leaf certificate: SANs, key size, validity, extended key usage.
- A real start on this machine works: `http://localhost:8080/api/health` and `https://localhost:8443/api/health` (with the generated CA as the trust root) both answer, and the setup page renders. Stop the server afterwards.
- `server/README.md` covers configuration, the start command, and the firewall instructions.
