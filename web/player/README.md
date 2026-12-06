# Karaoke player (host page)

The page that runs on the PC and is shown on the TV: the song library, the karaoke screen
with word-by-word lyrics, the stem mixer, and the mixing of phone microphones received over
WebRTC. In the words of `contracts/README.md` it is the **host**: it owns playback and mixer
state, answers the phones' WebRTC offers, and is the only thing that makes sound.

Vite + React + TypeScript. Everything shared with the other modules (types, the hub client,
the timing maths) is imported from `contracts/ts` through the `@contracts` alias; nothing
from there is copied.

## Running it

Needs Node 22, and `uv` for the mock backend. From `web/player/`:

```
npm install          # once
npm run mock         # terminal 1: the mock hub (REST + WebSocket + fixture songs) on port 8787
npm run dev          # terminal 2: the page on http://127.0.0.1:5173
```

Open `http://127.0.0.1:5173`, press **Start** (browsers keep audio locked until a click),
then **Sing** on "Demo song (synthetic)".

The app only ever uses same-origin relative URLs (`/api`, `/media`, `/ws`). In development
Vite proxies those three to the mock hub; set `KARAOKE_BACKEND` to point the proxy somewhere
else (for example the real server). In production the server hosts the built app at `/`.

To try a microphone without a phone, open
`http://127.0.0.1:5173/tests/phone-standin/index.html?name=Ada` in a second tab. It is the
minimal phone the tests use (dev server only, never part of the build). In that tab's
console `__phone.useTone(1830, 0.3)` sends a steady whistle (the feedback guard will catch
it) and `__phone.useVoice(330, 0.3)` a sung-note stand-in.

To see each job outcome, paste a link containing `fail-download`, `fail-oom`, `fallback`,
`hang` or `crash` into "Add a song".

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server on 127.0.0.1:5173 (strict port) |
| `npm run mock` | Mock hub on 8787 (`uv run --project ../../contracts --extra mock ...`) |
| `npm run build` | Type-check (`tsc --noEmit`) and build to `dist/` (`base: "/"`) |
| `npm test` | Vitest: the pure logic |
| `npm run test:e2e` | Playwright against the mock hub. Starts and stops the mock hub and Vite itself |
| `npm run test:build` | Build, then a Playwright smoke test against `vite preview` (what the server will host) |
| `npm run typecheck` | `tsc --noEmit` only |

The Playwright suite uses the installed Google Chrome (`channel: "chrome"`), so it downloads
no browser; `PW_CHANNEL=msedge` switches to Edge. It runs headless with Chrome's fake
microphone and `--mute-audio`: the audio graph runs and is measured, but the machine stays
silent. The hub allows one host, so the suite runs in one worker. Screenshots of the main
screens for a design review: `SCREENSHOTS=1 npx playwright test visual` (written to
`test-results/screens/`).

## How the code is organised

```
src/
  app/        the controller and one module per feature (framework-free)
  audio/      the audio engine, the microphone bus, and the pure audio logic
  rtc/        SDP munging and connId bookkeeping (pure)
  lyrics/     what the karaoke screen shows at a given time (pure)
  editor/     the lyric editor's document and every operation on it (pure)
  scoring/    scoring maths and the capture-time-to-song-position mapping (pure)
  library/    job-list bookkeeping (pure)
  api/        REST client
  lib/        store, formatting, plain-language wording, QR helper
  ui/         React components (render the store, call the controller)
  styles/     design tokens and CSS
tests/
  unit/           Vitest
  e2e/            Playwright specs and helpers
  phone-standin/  the minimal phone page used by the WebRTC tests
```

**One controller, React on the outside.** `app/controller.ts` owns the `HubClient`
(role host), the `AudioEngine`, the `MicBus` and the feature modules (`libraryFeature`,
`playbackFeature`, `mixerFeature`, `micFeature`, `guardFeature`, `queueFeature`,
`remoteFeature`, `editorFeature`, `scoreFeature`). They write to one small store (`lib/store.ts`); components read slices of
it with `useApp(selector)`. Values that change every frame (song position, level meters)
never go through the store: components read them from the engine inside
`requestAnimationFrame` and write a CSS variable.

**One code path per action.** The on-screen faders and a phone's `mixer.command` both end in
`mixer.set(path, value)`; the transport buttons and `playback.command` both end in the
methods of `playbackFeature`. The host publishes `playback.state` on every change and once a
second while playing, and `mixer.state` on every change.

**Pure logic is separate and unit-tested**: `audio/transport.ts`, `audio/mixerState.ts`,
`audio/howl.ts`, `audio/guardPolicy.ts`, `audio/fft.ts`, `lyrics/view.ts`, `rtc/sdp.ts`,
`rtc/connBook.ts`, `library/jobs.ts`, `editor/doc.ts`, `editor/history.ts`, `scoring/score.ts`,
`scoring/clock.ts`, and the noise gate's `GateCore`.

## The audio engine

Framework-free (`src/audio/`). React only calls it.

```
 stem source ─▶ stem gain ─┐
 stem source ─▶ stem gain ─┼─▶ music bus ─▶ master gain ─▶ limiter ─▶ speakers
 stem source ─▶ stem gain ─┘                    ▲
                                                │ monitor
 phone stream ─▶ high-pass 100 Hz ─▶ noise gate ─▶ gain / mute ─┬─▶ dry ──────────┐
   └▶ meter tap                                                 └─▶ reverb send ─▶ reverb
                                                                                  ▼
        mic sum ─▶ 6 notch slots ─▶ (howl detector tap) ─▶ limiter ─▶ voice volume
                ─▶ feedback duck ─▶ monitor gain (0 when micMonitor is false) ─┘
```

- **One `AudioContext`** with `latencyHint: "interactive"` (`createAudioContext()` in
  `engine.ts`). It is created when the page loads, suspended, so stems can be decoded and
  microphones attached early; the Start overlay resumes it from a click. It runs at the
  output device's own sample rate unless that is above 48 kHz, in which case it is pinned to
  48 kHz (some sound cards are set to 192 kHz, where a four-minute song would decode to over
  a gigabyte).
- **Loading**: `engine.load(track)` fetches each FLAC stem, `decodeAudioData`s it, and
  releases the previous track's buffers first.
- **Sample-synchronous stems**: `play()` creates one `AudioBufferSourceNode` per stem and
  starts them all with the same `when` (60 ms ahead) and the same offset. Pause and seek stop
  the nodes and create new ones at the new offset.
- **Position = the audio clock** (`audio/transport.ts`). Three positions are kept apart:
  *rendered* (the sample being produced now), *heard* (rendered minus
  `outputLatency`, falling back to `baseLatency`), and *published*
  (`{ positionSec, atServerMs }`, from which a phone's `livePosition()` reproduces the heard
  position). The lyrics and the published state use the heard position.
- **Gains never step**: every change is a short `setTargetAtTime` ramp (`rampTo`).
- **Limiters** are `DynamicsCompressorNode`s with a hard knee and a high ratio. Chrome adds
  make-up gain to that node on its own; `createLimiter()` follows each one with a trim that
  takes the boost back out, so "below the threshold" really means unity gain.
- **Microphones** (`audio/micBus.ts`): each remote stream is attached to a muted `<audio>`
  element (Chrome otherwise delivers silence to Web Audio) and to its own chain. The noise
  gate is an `AudioWorklet` (`audio/worklets/mic-gate.js`, no added delay); if worklets are
  unavailable the microphones run ungated. Meters tap the input, before gate, gain and
  monitor, so they keep moving when a microphone is muted or the monitor is off.
- **Feedback guard**: `app/guardFeature.ts` feeds the microphone mix to `audio/howl.ts`
  every 50 ms. One narrow, dominant peak that stays on one frequency without fading for
  300 ms is a howl; `audio/guardPolicy.ts` answers with a notch filter at that frequency, or
  by turning the voices down 6 dB at a time when a notch is not enough or the six slots are
  used up. The bus limiter and a conservative default voice volume (0.6) are the static
  layers underneath. Panic (`mic.panic` or the button) mutes every microphone.
- **Inspection for tests**: `engine.debug()`, `micBus.debug()` and `mics.debug()` return
  gains, levels and connection state; `window.__karaoke.controller` is the handle the
  Playwright tests use.

## WebRTC (host = answerer)

`app/micFeature.ts`, following `contracts/README.md` section 5:

- `rtc.offer` creates an `RTCPeerConnection` with the `iceServers` from `hello` (empty).
  The answer that is sent carries `a=ptime:10` and `usedtx=0;stereo=0` on the Opus `fmtp`
  line (`rtc/sdp.ts`). `jitterBufferTarget` is left unset.
- `rtc/connBook.ts` applies the `connId` rules: stale messages are ignored, an offer on the
  current `connId` renegotiates the same connection (ICE restart), a higher one replaces it,
  `connId: null` means everything with that peer.
- Connections are torn down on `rtc.hangup`, when the phone leaves `room.state`, and when
  the hub connection drops.
- Every phone gets `mic.level` five times a second: rms, peak, clipping, and `latencyMs`
  from `getStats()` (`jitterBufferDelay / jitterBufferEmittedCount`, over the last interval).

## After a reload

The hub replays the last `playback.state` and `mixer.state` right after `hello`. On the first
connection of a freshly loaded page the controller restores the mixer, puts the song back on
stage at its position, **paused**, and publishes fresh states. Phones notice the new host
(`hostEpoch` changed) and offer their microphones again; each strip returns with the settings
it had. Later reconnections of the same page never restore: its own state is the truth then.

## The lyric editor

Automatic lyrics are never perfect; on real singing the pipeline marks most songs
`needs_review`. The editor is where a person fixes a song, on the PC, with keyboard and mouse.
It is a whole-screen view (`src/ui/editor/`) driven by `app/editorFeature.ts`.

**Getting in.** The pencil on a song's row in the library, the pencil in the stage's control
bar, or `E` on the stage. A song whose lyrics are missing or doubtful shows an invitation next
to its warning badge ("Fix the lyrics" / "Add lyrics").

**What is on screen.** On the left, one row per line: when it starts (click the time to play
from there), its words in a text field, and how sure the automatic timing was. The selected
row opens up to show each word as a button, and the things that can be done to the line. On
the right, pinned: the stage's own lyric component (`LyricStage`) over the working copy, so
what is seen while editing is what the stage will show, and the transport. Below that, the
timing tools.

**How sure the pipeline was.** Word `confidence` averages about 0.3 on real singing, so a
yes/no flag would mark nearly everything. It is graded instead: *sure* from 0.6, *unsure*
from 0.35, *very unsure* below, shown as a stripe and a small meter on every row, as a strip
with one segment per word, and as a count in the header with a **Next to check** button (`U`)
that walks through the worst lines first. A word a person placed carries no grade.

**Text.** Type in a line's field; `Enter` confirms, `Esc` takes the typing back. Words that are
still there keep their timing (found by longest common subsequence, ignoring case and
punctuation); a corrected word takes the time of the word it replaces; new words go into the
silence next to them or share a neighbour's time. `Ctrl+Enter` splits the line at the cursor,
`Backspace` at the start of the text joins it to the line above, `Delete` at the end to the
line below. Lines can be added and deleted. **Paste new lyrics** replaces the whole text: with
the same number of lines every line keeps its place in the song.

**Timing, three ways.**

- *Tap along* (`T` line by line, `W` word by word). The song plays from a little before the
  selected line and every press of `Space` marks the start of the next line (or word) at the
  position being *heard* at that moment. A tapped line keeps the length it had and its words
  are shared out over it in proportion to their length; the line before ends there at the
  latest, and lines still to come are moved out of the way. Holding the key until the line
  (or word) ends sets its end as well. `Backspace` steps back one, `Esc` stops. One undo takes
  a whole run back.
- *Nudge.* `←` `→` move the selected line 50 ms earlier or later (`Shift`: 10 ms).
  `Ctrl+←` `Ctrl+→` pick a single word of the line, which the arrows then move on its own.
  A neighbour gives way by shortening its nearest word; the move stops where the neighbour has
  nothing left to give.
- *Whole song.* `[` `]`: the same `lyrics.offsetMs` the stage's nudge control changes.

**Listening.** `Space` plays and pauses, `Enter` plays from the selected line, `L` plays it
round and round. The editor uses the one audio engine through `playbackFeature`, so the song
has to be on the karaoke screen: with an empty stage it goes there by itself (and comes off
again when the editor closes); when another song is on stage the editor asks first, and the
words can be edited without sound meanwhile. While the editor is open the queue does not
advance and the stage's keys are off.

**Time it automatically.** `POST /api/tracks/{id}/realign` with the text as it stands; the job's
stage and progress are shown, nothing can be changed meanwhile, and the result is loaded when
it completes (as one step that can be undone). It can be stopped.

**Saving.** `Ctrl+S` or the button: `PUT /api/tracks/{id}/lyrics` with `baseRevision`. Every
operation of the editor already leaves the lines satisfying the track rules of
`contracts/README.md` section 1 (`editor/doc.ts`, held to that by a property test), and what is
sent is repaired and checked once more; an invalid document is never sent. After a save the
stage shows the new lyrics without a reload and `playback.state.lyricsRevision` tells the
phones. A `409` because the lyrics changed elsewhere offers both versions (*Keep my version* /
*Take the other version*, which keeps mine one undo away); a change made elsewhere is also
noticed while editing, through `tracks.changed`. A `409` because a job is running on the song,
and a `422`, are said in plain words. Leaving with unsaved changes asks (*Save and close* /
*Don't save* / *Keep editing*), and so does the browser on reload.

**Conventions the editor writes into `Word.confidence`.** `1` for a word placed by a tap or a
word nudge, `null` for a word whose time was shared out inside a line a person placed, `0` for
a line that was pasted or added and has not been timed yet (shown as "not timed").

## Scoring

Phones detect pitch themselves and send `pitch.frames` (contracts section 6); the host turns them
into scores. `app/scoreFeature.ts` follows the song, `scoring/score.ts` does the maths.

- **Reference.** When a song goes on stage its `pitch.json` (`track.pitch.path`, own `hopMs`) is
  fetched. A song without `pitch` is not scored; with phones in the room the stage says
  "No scores for this song".
- **Mapping frames to the song.** Every stretch of uninterrupted playing is a *segment*, opened on
  play (or a seek while playing) with the engine's published point and closed on pause, seek, stop
  or the end (`scoring/clock.ts`). A frame captured at `startServerMs + i * hopMs` is placed with
  the segment it falls in, at the heard position, minus the *voice delay* setting. Frames captured
  while the song was not playing, or before the position it was started from, are dropped;
  frames still on their way after a pause land where they were sung.
- **Each singer** is written onto a 10 ms grid of song positions; "no data" is kept apart from
  "silent". Playing from a position again forgets that singer's data from there on, so a line sung
  again replaces its earlier result.
- **A line** is scored 0.6 s after it ends (frames still in flight), where the reference is voiced
  inside the line's window (the lyric offset applied) *and* the singer sent data: a singer who
  joins mid-song or mid-line is scored from where they joined, and a line with no data from them is
  skipped. A frame is a hit when its pitch is within the tolerance of the reference in any octave
  (default one semitone, a setting). Unvoiced frames and frames under about -50 dBFS are misses. A
  constant lag from -150 to +150 ms (25 ms steps) is tried per line and the best kept, so capture
  delay does not punish anyone. `linePct` = hits / scorable, `points` = round(linePct x 1000),
  `total` = sum of each line's latest points, `streak` = lines in a row at 60 % or better.
- **Publishing.** `score.update` per singer at the end of each line; `score.final` 0.7 s after the
  song ends, ranked by total (equal totals share a rank), with `accuracyPct` = all hits / all
  scorable frames. Names come from `room.state`.
- **On the stage.** The running total sits in each singer's chip (score-only phones get a chip of
  their own); it changes once per line. When the song ends a results card shows; if a song is
  queued, "up next" is announced about 8 seconds later instead of straight away.
- **Settings** (mixer sheet, "Scores", kept in this browser's `localStorage`): on/off, how close
  counts as right (half a semitone to two), voice delay (-500..+500 ms). Off means nothing is
  scored, shown or published.
- **Cost.** No audio-thread work: a few hundred numbers a second handled from the `pitch.frames`
  message, a 200 ms timer that checks for finished lines, and one store write per line.
- While the lyric editor is open nothing is scored, and lines that went by meanwhile are skipped.

## Keys

`Space` play / pause · `←` `→` 5 s back / forward · `N` next song · `[` `]` lyrics earlier /
later · `M` mixer · `L` songs / stage · `Q` join codes · `F` full screen · `E` edit the lyrics.

In the lyric editor: `Space` play / pause · `↑` `↓` line · `Enter` play from the line · `L` loop
it · `←` `→` nudge (`Shift`: a little) · `Ctrl+←` `Ctrl+→` pick a word · `[` `]` whole song ·
`E` edit the words · `T` / `W` tap along by line / by word · `U` next line to check ·
`Delete` delete the line · `Ctrl+Z` / `Ctrl+Y` undo / redo · `Ctrl+S` save · `Esc` leave.

## Not verified

Scoring has only been exercised with the phone stand-in, which sends the reference melody back
(`tests/phone-standin/main.ts`, `sing()`); nothing has been measured with real voices and a real
phone's pitch detector. The tolerance, the quiet threshold and the lag window are first guesses.
