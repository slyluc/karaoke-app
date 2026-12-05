# Agent C, Phase 3 — lyric editor and scoring (`web/player/`)

Read `docs/briefs/COMMON.md`, then `docs/briefs/PHASE3.md`, then `web/player/README.md` and `handoffs/C-C1.json` … `C-C6.json`. Your letter is **C**; your milestones are **C7** and **C8**.

The karaoke screen is finished and tested (113 unit tests, 43 end-to-end tests). You add two features to it without breaking what is there.

## C7 — Lyric editor

Automatic lyrics are never perfect: the transcription mishears words and the timing drifts. The editor is how a person fixes a song in a minute or two, on the PC, with keyboard and mouse.

- **Open it** from a song's row in the library and from the stage. A song with `lyrics.status` `needs_review` or `none` invites it.
- **Text**: edit the words of a line; split a line in two at the cursor; join a line with the next; add and delete lines. Editing text keeps the timing of unchanged words and spreads changed words over the line's existing span.
- **Timing**, three ways:
  - *Tap along*: the song plays (use the existing audio engine) and each press of a key marks the start of the next word, or of the next line in a quicker line-only mode. Words inside a tapped line are spread evenly unless tapped individually.
  - *Nudge*: move a line or a single word earlier or later in small steps, with the keyboard.
  - *Whole song*: the existing global offset.
- **Preview**: play from any line and watch the same highlight the stage shows. Looping one line is useful.
- **Starting from nothing**: a song with no lyrics accepts pasted text and then either tap-along or "time it automatically".
- **Time it automatically**: `POST /api/tracks/{id}/realign` with the edited text, show the job's progress, load the result when it completes.
- **Save** with `PUT /api/tracks/{id}/lyrics` and `baseRevision`. What you send must satisfy the track rules in `contracts/README.md` section 1 (order, no overlap, line start/end equal to first/last word); repair small violations before sending and never send an invalid document. A `409` means it changed elsewhere: refetch and offer to keep the local edit. A `422` is shown in plain words.
- Unsaved changes are never lost silently (leaving the editor asks).
- Undo and redo.
- The server sets `lyrics.status` to `aligned` after a successful edit and bumps `revision`; the stage must pick the new lyrics up without a reload (the phone follows through `playback.state.lyricsRevision`).

## C8 — Scoring

Phones send `pitch.frames` (see `contracts/README.md` section 6 and `fixtures/ws/pitch.frames.json`); the host turns them into scores. You build the host side.

- Load the song's reference contour (`track.pitch.path`, a `PitchData` file with its own `hopMs`). No `pitch` on the track means no scoring for that song, said plainly.
- Map each frame to a song position with the playback clock (frames carry `startServerMs`; you know position and `atServerMs`). Allow a configurable latency compensation and search a small window (about ±150 ms) so capture delay does not punish singers. Ignore frames while paused or seeking.
- Compare only where the reference is voiced and inside a lyric line. Be octave-agnostic (a low voice singing an octave down is right). Count a frame as a hit within a tolerance (start at one semitone; make it a setting). Unvoiced or very quiet frames are misses, not errors.
- At the end of each line publish `score.update` per singer (`linePct`, `points`, `total`, `streak`); at the end of the song publish `score.final` with ranks. Singers who join mid-song are scored from where they joined.
- On the stage: a small live score per singer next to their microphone chip, and a results card when the song ends (before the "up next" countdown). A setting turns scoring off entirely; when off, nothing is published.
- Scoring must cost nothing noticeable: no work on the audio thread, no layout thrash on the stage.

## Testing

- Vitest: the editor's pure operations (split, join, retime, nudge, repair, undo) always produce documents that pass the track rules — test this as a property over many random edits; the scoring maths with synthetic frames (perfect, an octave down, a semitone off, late by 100 ms, silent).
- Playwright against the mock hub: edit a word and save (revision goes up, stage shows the new word); tap-along retimes a line; realign runs as a job and the result loads; a 409 is handled; the phone stand-in sends `pitch.frames` built from the fixture's `pitch.json` and gets `score.update` with a high score, and a deliberately wrong contour gets a low one; `score.final` arrives at the end; scoring off publishes nothing.
- The existing suites still pass.

## Done when

- `npm run build`, `npm test` and `npm run test:e2e` all pass on the final code, and you ran them.
- Reports `handoffs/C-C7.json` and `handoffs/C-C8.json` are written, your work is committed on your branch, and `web/player/README.md` describes the editor and the scoring.
