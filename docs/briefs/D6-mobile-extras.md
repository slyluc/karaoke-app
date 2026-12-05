# Agent D, Phase 3 — pitch, lyrics on the phone, scores (`web/mobile/`)

Read `docs/briefs/COMMON.md`, then `docs/briefs/PHASE3.md`, then `web/mobile/README.md` and `handoffs/D-D1.json` … `D-D5.json`. Your letter is **D**; your milestones are **D6** and **D7**.

The phone page is finished and tested (169 unit tests, 77 end-to-end tests). You add to it without breaking what is there.

## D6 — Pitch detection and the score-only fallback

Scores must not depend on the audio connection, so each phone measures its own singing and sends numbers (see `contracts/README.md` section 6 and `fixtures/ws/pitch.frames.json`).

- Detect pitch on the stream that is already captured (never a second `getUserMedia`). Use an `AudioWorklet` with a proven method (YIN or McLeod), tuned for singing: about 80 Hz to 1000 Hz, 20 ms hop.
- **The page must still never produce sound.** Processing audio without an audible output path is the tricky part: find a way that keeps the worklet running in Chrome and Safari and keeps the existing "no audio output" tests meaningful (adjust them only as far as truly necessary, and explain it in the report). Starting an `AudioContext` on iOS can change the audio session; note what you could and could not check.
- Send `pitch.frames` about five times a second: contiguous frames, `f0` in Hz with `0` for unvoiced or too quiet, `rms` per frame, `startServerMs` being the server-synced capture time of the first frame (`hub.serverNow()` corrected for buffering). Send only while the microphone is on, not muted, and a song is playing.
- **Score-only fallback**: when the audio connection cannot be established after the retry ladder (or drops and cannot be restored), switch to `mic.state { status: "score_only" }`, keep sending `pitch.frames`, and say plainly that the room cannot hear this phone but it still scores. Keep trying the audio connection in the background at a slow pace and return to `live` when it works.
- Report microphone settings honestly: `MicConstraints` fields may now be `null` (contracts v1.1.0). Send `null` for a setting the browser did not report instead of filling it in, and show "not reported".
- Battery and heat matter on a phone: no work when idle, and nothing heavy on the main thread.

## D7 — Lyrics and scores on the phone

- **Lyrics**: on the microphone tab show the current line with the word highlight and the next line, using the track from `GET /api/tracks/{id}` and `livePosition` + `locateLyric` from the contracts (apply `lyrics.offsetMs`). Follow track changes, seeks and pauses; refetch when `playback.state.lyricsRevision` changes. A singer looking at the phone instead of the TV must be able to sing from it. It must stay smooth on a mid-range phone.
- **Scores**: from `score.update` show this singer's running total, the last line's result and the streak in a way that is encouraging rather than distracting; from `score.final` show the results card with everyone's rank. If scoring is off or the song has no reference, show nothing about scores.
- Songs with no lyrics, and phones without a microphone slot, still get sensible screens.

## Testing

- Vitest: the detector on synthetic signals (pure tones across the range within a few cents, a tone with harmonics, vibrato, silence and noise reported as unvoiced, a pitch glide), frame batching and timestamps, the score-only state machine.
- Playwright against the mock hub with the fake microphone (Chrome's fake device plays a repeating beep): `pitch.frames` reach the host stand-in with plausible values and timestamps; none are sent while paused or muted; a host stand-in that never answers leads to `score_only` with frames still flowing; lyrics follow playback and a revision change; score messages from the host stand-in appear on the phone.
- Add a state-screenshot for each new screen to the existing screenshot spec.
- The existing suites still pass, including the layout check at 360 px.

## Done when

- `npm run build`, `npm test`, `npm run test:e2e` and `npm run test:e2e:build` all pass on the final code, and you ran them.
- Reports `handoffs/D-D6.json` and `handoffs/D-D7.json` are written, your work is committed on your branch, and `web/mobile/README.md` describes the new parts and what remains unverified on real phones.
