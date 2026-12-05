# Karaoke server

The hub of the karaoke app. One process on the karaoke computer that provides

- the REST API and the WebSocket hub (`contracts/README.md` sections 3 and 4),
- a job queue that runs the song-processing pipeline, one song at a time,
- local HTTPS, so phones may use their microphones,
- the two web pages: the karaoke screen (`/`) and the phone page (`/m/`).

Everything stays on the home network. The server makes no outbound connections.

## Start

From the project folder (`Karaoke app`), once to install and then to run:

```powershell
uv sync --project server
uv run --project server python -m karaoke_server
```

It prints where to go:

```
Karaoke server is running.

  On this computer:      http://localhost:8080/
  Phones, first time:    http://192.168.1.20:8080/setup?t=...
  Phones, to join:       https://192.168.1.20:8443/m/?t=...
                         (both are shown as QR codes on the karaoke screen)

Press Ctrl+C to stop.
```

- **On the karaoke computer** open `http://localhost:8080/`. No certificate is involved there.
- **Phones** scan the QR codes on the karaoke screen. The first time, a phone goes through the setup page once (below).
- Stop with **Ctrl+C**. A song that was being processed is stopped with it and can be retried after the next start.

`--verbose` shows debug messages; `--version` prints the version.

### The two addresses

| Address | Who | What |
|---|---|---|
| `https://<pc-address>:8443` | phones (and anything else on the network) | everything: pages, API, live connection, audio files |
| `http://<pc-address>:8080` | other devices | only the certificate setup page (`/setup`) and the certificate download (`/ca.crt`, `/ca.pem`) |
| `http://localhost:8080` | the karaoke computer itself | everything |

Requests from the karaoke computer itself need no room token. Every other device must send the room token (it is inside the join link). The token is new every time the server starts, so old join links stop working after a restart.

## Phones cannot connect? Windows Firewall

The server does not change the firewall. Phones need two inbound ports on the karaoke computer: **TCP 8443** and **TCP 8080**.

**Option 1 — when Windows asks.** The first time the server starts, Windows may ask whether Python may communicate on your networks. Tick **Private networks** and choose **Allow access**.

**Option 2 — the script.** If that question never appeared, or was cancelled:

1. Open the Start menu, type `PowerShell`, right-click it and choose **Run as administrator**.
2. Go to the project folder and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\server\tools\allow-firewall.ps1
   ```

   It adds two "allow" rules for ports 8443 and 8080, for **Private** networks only, and tells you if your network is set to Public. To remove the rules again: the same command with `-Remove`.

**Option 3 — by hand.** Windows Security › Firewall & network protection › Advanced settings › Inbound Rules › New Rule… › Port › TCP, specific ports `8443, 8080` › Allow the connection › Private only.

Still not working?

- The phone and the computer must be on the **same Wi-Fi**. A **guest Wi-Fi**, or a router option called **client isolation** / **AP isolation**, keeps devices apart: use the normal home network.
- Windows must treat the home network as **Private**: Settings › Network & internet › Wi-Fi (or Ethernet) › your network › Network profile type › Private network.
- If the firewall question was once answered with **Cancel**, Windows saved a blocking entry for Python that wins over allow rules. Remove the "Python" entries under Control Panel › Windows Defender Firewall › Allow an app or feature through Windows Defender Firewall, then start the server again.
- Give the computer a fixed address in the router (a **DHCP reservation**). Its address is part of the join link, so a new address means a new link.

## Phones and the certificate

A phone's browser only lets a page use the microphone over HTTPS with a certificate the phone trusts. So the server keeps its own small certificate authority (CA) in `data/certs/`:

- `ca.pem` / `ca.crt` / `ca.key` — the **root CA**. Created at the first start and then kept. Each phone installs and trusts it once, through the setup page.
- `server.pem` / `server.key` — the **server certificate**, signed by that CA. It covers `localhost`, the computer's name and every IPv4 address of the computer, and is issued again automatically when an address changes (also while the server runs) or when it gets close to its end date. Phones notice nothing, because the CA stays the same.

The setup page (`http://<pc-address>:8080/setup`) walks through it:

- **iPhone / iPad** (Safari): download the certificate → install the downloaded profile in Settings → Settings › General › About › Certificate Trust Settings → switch on full trust.
- **Android** (Chrome; a screen lock is required): download the certificate → Settings › Security & privacy › More security settings › Encryption & credentials › Install a certificate › CA certificate.

Good to know:

- `data/certs/ca.key` is what makes the CA trustworthy. Keep the `data` folder private and do not copy it to other people. Deleting `data/certs` makes a brand-new CA at the next start; every phone then has to go through the setup page again (and should remove the old profile).
- The server never touches the certificate store of Windows or of any phone.
- Extra names for the certificate (for example a name your router gives the computer): `KARAOKE_EXTRA_HOSTS`.

## Configuration

All settings are environment variables. None is required.

| Variable | Default | Meaning |
|---|---|---|
| `KARAOKE_DATA_DIR` | `<project>\data` | Where the library, uploads, certificates, models and the database live |
| `KARAOKE_PIPELINE_CMD` | `uv run --project "<project>\pipeline" python -m karaoke_pipeline` | The song-processing command. A command line (quote paths with spaces) or a JSON list. The server adds `run --request … --workdir …` or `doctor` |
| `KARAOKE_LAN_IP` | detected | The address phones should use, if detection picks the wrong network adapter |
| `KARAOKE_BIND_HOST` | `0.0.0.0` | Address to listen on. `127.0.0.1` = this computer only (no phones) |
| `KARAOKE_HTTPS_PORT` | `8443` | Port of the secure listener |
| `KARAOKE_HTTP_PORT` | `8080` | Port of the plain listener (setup page; whole app for this computer) |
| `KARAOKE_PLAYER_DIST` | `<project>\web\player\dist` | Built karaoke screen, served at `/` |
| `KARAOKE_MOBILE_DIST` | `<project>\web\mobile\dist` | Built phone page, served at `/m/` (build it with Vite `base: "/m/"`) |
| `KARAOKE_EXTRA_HOSTS` | none | Comma-separated extra names or addresses the server answers to; they are also put in the certificate |
| `KARAOKE_CORS_ORIGINS` | none | Comma-separated origins allowed to call the API from another port (development with a Vite dev server, e.g. `http://localhost:5173`) |
| `KARAOKE_JOB_IDLE_TIMEOUT_SEC` | `1200` | A pipeline that prints nothing for this long is treated as hung and stopped |
| `KARAOKE_MIN_FREE_DISK_GB` | `2` | A job is not started with less free space than this (`DISK_FULL`) |
| `KARAOKE_MAX_UPLOAD_MB` | `1024` | Largest accepted upload |
| `KARAOKE_WORK_RETENTION_DAYS` | `7` | How long the intermediate files of a failed or cancelled job are kept for a retry (cleaned at start-up) |

Example, in PowerShell:

```powershell
$env:KARAOKE_DATA_DIR = "D:\Karaoke data"
uv run --project server python -m karaoke_server
```

The settings that can be changed while the server runs (`holdProcessingDuringPlayback`, `useLrclibByDefault`, `maxDurationSec`) are not environment variables: they are `GET`/`PUT /api/settings` and are stored in the database.

## The data folder

```
data\
  karaoke.db            jobs, the song queue, settings (SQLite)
  library\<trackId>\    one folder per song: track.json, stems\, pitch.json, request.json, lyrics.original.json
  uploads\<uploadId>\   uploaded files waiting to be processed (removed once the song exists)
  certs\                the certificate authority and the server certificate
  models\               model cache, passed to the pipeline
  logs\<jobId>.log      everything the pipeline printed for a job (the newest 100 are kept)
```

The library folder is the source of truth for songs: it is scanned at start-up, every `track.json` is checked against the contract, and folders that fail the check are skipped (and named in the log), never deleted. Copying a valid song folder in while the server is stopped adds the song.

## How jobs behave

- One song is processed at a time, in the order the requests came in.
- Cancelling stops the whole pipeline process tree. So does stopping the server.
- A pipeline that crashes, or says nothing for `KARAOKE_JOB_IDLE_TIMEOUT_SEC`, fails the job with `INTERNAL` and `retryable: true`; the last 50 log lines are in `error.details.log`.
- After a restart, a job that was running is reported as failed and retryable; jobs that were waiting are queued again.
- Retry (`POST /api/jobs/{id}/retry`) creates a new job on the same song folder, so the pipeline can reuse the stages it had finished.
- The same YouTube video is not processed twice: a link to a video that is already in the library answers `200` with `existingTrackId`; one that is already queued or running answers `202` with that job.
- With the setting `holdProcessingDuringPlayback`, no job is *started* while a song is playing.

## Development

```powershell
cd server
uv sync
uv run pytest -q                 # the whole suite; uses contracts' fake pipeline as a real subprocess
```

Real-start check (starts the server on `127.0.0.1` only, with a throw-away data folder and the fake pipeline, talks to both listeners, and stops it again):

```powershell
uv run --project server python server\tools\smoke_check.py
```

Running against the fake pipeline by hand:

```powershell
$env:KARAOKE_PIPELINE_CMD = '["python", "-m", "karaoke_contracts.fake_pipeline"]'
$env:KARAOKE_DATA_DIR = "$env:TEMP\karaoke-dev"
uv run --project server python -m karaoke_server
```

Layout:

| File | What |
|---|---|
| `karaoke_server/app.py` | `create_app()`: wiring, start-up and shutdown |
| `karaoke_server/run.py` | the start command: both listeners, signals, certificate reload |
| `karaoke_server/access.py` | the access rule (local / room token / plain-HTTP gate / Host and Origin checks) |
| `karaoke_server/api.py` | REST routes |
| `karaoke_server/realtime.py` | `/ws` around `karaoke_contracts.hub.Hub` |
| `karaoke_server/jobs.py`, `proctree.py`, `pipeline_cmd.py` | job runner, process-tree kill, pipeline command and health check |
| `karaoke_server/library.py`, `uploads.py`, `media.py` | songs on disk, uploads, file serving with `Range` |
| `karaoke_server/certs.py`, `setup_page.py`, `pages.py` | certificates, the setup page, CA download |
| `karaoke_server/static.py` | the two built web pages, placeholder page, single-page-app fallback |
| `karaoke_server/db.py`, `config.py`, `netinfo.py`, `state.py`, `errors.py` | storage, settings, addresses, shared state, error shape |
| `tools/allow-firewall.ps1` | firewall rules, for you to run as administrator |
| `tools/smoke_check.py` | real-start check |

Notes for the web pages:

- The phone page must be built with Vite `base: "/m/"`; the karaoke screen with the default `/`.
- A page that is not built yet shows a short "not installed yet" page (status 503) instead of an error; the build is picked up without restarting the server.
- A WebSocket that is refused gets an `error` message first and then a close code: `4400` bad parameters, `4401` no or wrong room token, `4403` `role=host` from another device.

## Optional TV host access

At the project owner's request, the PC player now has a **TV screen** switch.
`GET /api/tv` and `PUT /api/tv` (`{"enabled": true|false}`) are local-only.
Enabling issues a separate random TV capability and a six-digit pairing code.
The PC receives short HTTP/HTTPS pairing addresses and the code, not a long URL token.
Unauthorised HTTP requests to `/` go to `/tv`; its form exchanges the code for the
TV cookie and redirects to `/`. Pairing enforces Host/Origin checks and a global
limit of five attempts per minute. It permits remote host connections and HTTP access for that TV, with an
HttpOnly, SameSite=Strict session cookie covering assets, API and media requests.
Phone room tokens do not grant this HTTP or host access. TV access also permits
reading `/api/session` for phone QR codes; settings changes and track deletion
remain local-only. This is an explicit exception to the default access rules above.

Disabling revokes the capability and disconnects the remote host. Enabling again
issues a new capability and pairing code; restarting the server disables access. The existing hub
retains one host, so the TV replaces the PC and the PC audio context is suspended.
The current song is restored paused on the TV. TV host ICE addresses are not
rewritten to the PC's IP. Use HTTP on a trusted LAN to avoid certificate installation;
HTTPS requires trusting the existing karaoke CA on the TV. WebRTC and optional
AudioWorklet support vary by TV browser and need device verification.
