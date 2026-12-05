# Karaoke app

A private, fully local karaoke app: paste a YouTube link or upload a song, AI models split it into instrumental / lead vocal / backing vocal and time the lyrics word by word, and phones on the same Wi-Fi act as microphones and remotes.

The project is being built in phases. See:

- `docs/STATUS.md` — where the build stands right now
- `docs/PLAN.md` — the full plan and architecture
- `contracts/README.md` — the data contracts every module follows

## Layout

| Path | What |
|---|---|
| `contracts/` | Shared contracts, fixtures, mock hub (frozen at v1.0.0) |
| `pipeline/` | ML pipeline: download, stem separation, lyric timing, pitch |
| `server/` | FastAPI server: API, WebSocket hub, job queue, local HTTPS |
| `web/player/` | Host screen: lyrics, mixer, microphone ingestion |
| `web/mobile/` | Phone page: microphone and remote control |
| `handoffs/` | Progress files and milestone reports from the build agents |
| `data/` | Runtime data (library, models, certificates). Not in git |
