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

## TV screen (requested by the project owner)

Added at the owner's request: a PC-controlled **TV screen** switch lets a TV browser
play the music and show lyrics while the PC continues running the server.

1. Start the server normally (not `-LocalOnly`) and open `http://localhost:8080/` on the PC.
2. Select **TV screen** (also available before Start), then enable **Allow TV to play music and show lyrics**.
3. Open the displayed short HTTP address (for example `http://172.16.1.180:8080`) in the TV browser on the same home network, then enter the six-digit pairing code shown on the PC. Bookmark the address for next time. No certificate installation or long token is needed.
4. Press **Start**, then **Play** on the TV. The TV takes over the single host role; PC audio is suspended. An existing song is restored paused.
5. On the PC, use **TV screen** in the takeover overlay to turn access off and reclaim playback. The TV disconnects and its pairing code and session expire. Server restarts also disable TV access.

TV links are separate from phone join links. Keep them within your trusted home network;
the default TV link uses unencrypted HTTP to avoid smart-TV certificate limitations.
The existing private-network firewall rule for TCP 8080 must allow the connection.
Phones continue using HTTPS on port 8443. Phone microphone reception depends on the
TV browser's WebRTC support; the TV panel also provides an HTTPS link for browsers
that require a secure context (the TV must trust the karaoke CA). HTTP may lack the
optional AudioWorklet noise gate. Actual TV sound, lyrics and phone microphones still
need verification on the owner's TV. This change was requested by the owner; validation
is intentionally limited to the player build and targeted server access checks.

TV pairing was simplified at the owner's request: the address stays short and the
six-digit code is exchanged for a session cookie. Five attempts per minute are allowed.
Switch TV access off and on to generate a new code. The address remains reusable as
long as the PC's network IP stays the same.
