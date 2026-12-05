# Karaoke app

A private, fully local karaoke app: paste a YouTube link or upload a song, AI models split it into instrumental / lead vocal / backing vocal and time the lyrics word by word, and phones on the same Wi-Fi act as microphones and remotes. Everything runs on this computer.

## Try it

Once, to install (about 17 GB of Python environments and models; safe to run again):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
```

Then, every time:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run.ps1
```

1. Open **http://localhost:8080/** on this computer. That is the karaoke screen.
2. The first time, Windows asks whether Python may communicate on your networks. Tick **Private networks** and choose **Allow access**, or phones cannot connect.
3. Add a song: a YouTube link or an audio file, optionally with pasted lyrics. Processing takes a few minutes per song on the GTX 1060.
4. Press the phone button on the karaoke screen for the two QR codes. A phone scans the **setup** code once to trust this computer's certificate (the page walks through it), then the **join** code to become a microphone and remote.

`run.ps1 -LocalOnly` starts it for this computer only (no phones, no firewall question).

If pasted links stop working after a YouTube change: `powershell -ExecutionPolicy Bypass -File .\scripts\update-ytdlp.ps1`.

## Good to know

- Use wired speakers or a TV in game mode. Bluetooth speakers add far more delay than the network does.
- A phone held close to the speakers can howl; the screen has a "Mute all" button and every phone has "Silence all microphones".
- Phones and this computer must be on the same Wi-Fi (not a guest network).
- Troubleshooting for phones, the firewall and certificates: `server/README.md`.

## Where things are

| Path | What |
|---|---|
| `docs/STATUS.md` | Where the build stands, what is verified and what is not |
| `docs/PLAN.md` | The plan and architecture |
| `contracts/` | Shared data contracts, fixtures and mock server |
| `pipeline/` | ML pipeline: download, stem separation, lyric timing, pitch |
| `server/` | Server: API, live connection hub, job queue, local HTTPS |
| `web/player/` | Karaoke screen |
| `web/mobile/` | Phone page |
| `tests/integration/` | Tests of the real server with both pages, and with the real pipeline |
| `scripts/` | `setup.ps1`, `run.ps1`, `update-ytdlp.ps1` |
| `handoffs/` | Reports from the build agents |
| `data/` | Your library, models and certificates. Not in git; keep it private |
