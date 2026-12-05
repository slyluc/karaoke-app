# Agent B progress

Last updated: 2026-12-05 (session 2; ALL MILESTONES COMPLETE)

## Milestones
- [x] B1 — uv project, config, data dir, SQLite, app factory, health, settings (report: handoffs/B-B1.json)
- [x] B2 — library and REST: uploads, tracks, media Range, lyrics edit, delete, error shape (report: handoffs/B-B2.json)
- [x] B3 — job runner: success, failure, fallback, hang (cancel + idle), crash, restart, retry, de-dup, re-align (report: handoffs/B-B3.json)
- [x] B4 — WebSocket endpoint around Hub: access rule, close codes, queue persistence, broadcasts, shutdown (report: handoffs/B-B4.json)
- [x] B5 — certificates, two listeners, setup page, /api/session with QR, LAN detection (report: handoffs/B-B5.json)
- [x] B6 — static hosting, start command, README, firewall script (report: handoffs/B-B6.json)

## Current step
Nothing in progress. Everything in docs/briefs/B-server.md is done; the final message has been sent to the orchestrator.

## Final state
- Full suite: 126 passed (16 B1 + 49 B2 + 28 B3 + 12 B4 + 14 B5 + 7 B6); every REST response validated against the contract models.
- Real start (`server/tools/smoke_check.py`, loopback bind, scratch data dir, fake pipeline): all 13 checks passed; server stopped cleanly, ports 8080 and 8443 free, no process left.
- Nothing written outside `server/` and `handoffs/B-*`.

## Next (for the orchestrator / phase 2, not for Agent B's phase-1 scope)
- scripts/run.ps1 -> `uv run --project server python -m karaoke_server`
- confirm web/mobile is built with Vite `base: "/m/"`
- real phones: firewall (user runs `server/tools/allow-firewall.ps1` as administrator, or answers the Windows question), CA install through /setup on iOS and Android
- real pipeline end to end (videoId, revision bump on re-align, resume on retry)
- open contract questions listed in B-B2.json, B-B3.json, B-B4.json (`contractChangeRequests` / `contractDeviations`)

## Not verified (see the reports for details)
- all-interfaces bind and any access from a phone; certificate install steps on real iOS/Android
- allow-firewall.ps1 was only parsed, never run
- the real pipeline; resume of finished stages (the fake pipeline has no stage markers)
- the address watcher's live certificate reload
- the other agents' built pages as served by this server (no browser was used)

## Notes for whoever continues
- Run tests with: `cd server && PYTHONDONTWRITEBYTECODE=1 uv run --no-sync pytest -q` (the env var keeps `__pycache__` out of contracts/, which had none). Full suite: 126 passed (about 45 s on an idle machine, up to 150 s while the other agents are busy).
- Test harness (`tests/conftest.py`): `server` fixture = started app on a temp data dir with a space in its path, fake pipeline with step 0. `server.local` is a loopback HTTPS client; `server.phone()` is a LAN client with the token; `server.client(addr, base_url=HTTP)` simulates the plain listener. All share one event loop through `client.portal = local.portal`. Every REST response is validated against the contract automatically (`REST_CONTRACT` table: add new routes there). `server.spy(role)` joins the hub without a socket and records broadcasts.
- Fake pipeline scenarios are chosen by a marker inside the YouTube URL; video ids must be 11 chars for de-dup, e.g. `hang0000001`, `crash000001`, `fail-oom001`, `fallback001`, and `abcdefghijk&x=fail-download`.
- Listener is told apart by request scheme (https/wss = 8443 listener, http/ws = 8080 listener). uvicorn must run with `proxy_headers=False`.
- Access middleware also checks the Host header (must be localhost, the hostname, or a local IP) and the Origin of state-changing/WS requests (DNS-rebinding and cross-site protection for the "local needs no token" rule). Tests therefore use base URLs `https://localhost:8443` and `http://localhost:8080`.
- Installed versions are new: starlette 1.10 (TestClient needs `httpx2`), uvicorn 0.55 (has `ssl_context_factory`, `Server.capture_signals`, `serve(sockets=...)`), websockets 17.
- Real-start checks must bind 127.0.0.1 only (`KARAOKE_BIND_HOST=127.0.0.1`) and use a scratch `KARAOKE_DATA_DIR`, so no Windows Firewall prompt appears and nothing is written outside `server/`.
- Design decisions: `Job.trackId` stays null for a create job until it completes (internal `target_track_id` in JobRecord); realign jobs carry the track id from the start. Retry creates a new job record that reuses the same target track directory. Graceful shutdown kills the pipeline and leaves the job "running" in SQLite so the next start marks it failed + retryable (same path as a crash).
- WebSocket test URLs must be absolute (`wss://localhost:8443/ws?...` or `ws://localhost:8080/ws?...`): Starlette's TestClient ignores base_url for websockets. TestClient also cannot exit while test sockets are still open (it waits for them), so close sockets before `server.stop()`.
- Smoke check command (binds loopback only, no firewall prompt): `uv run --no-sync --project server python server/tools/smoke_check.py --data-dir "<scratch dir>"` from the project root.
- Do not write Python that contains backslashes through a bash heredoc + inline `python -` string replacement: the escapes get eaten (a regex in run.py was damaged that way once and repaired). Use the Write/Edit tools for such code.
- Timing-sensitive tests must not assume the fake pipeline starts within a second: the machine is heavily loaded while agent A runs ML jobs.
