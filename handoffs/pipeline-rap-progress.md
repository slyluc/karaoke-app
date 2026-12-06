# pipeline-rap progress (complete)

## Done (commit f23e965, plus this WIP commit)
- New `pipeline/stagekit/karaoke_stagekit/lyrics_gaps.py` (pure, no deps): rate cap
  `MAX_INTERPOLATED_WPS = 6.0` (fast rap is 4-6 w/s), `is_weak_anchor` (score < 0.5, or
  <= 4 words and < 0.75, or < 2 words matched in the transcript), `VoiceActivity` (frame RMS,
  30 dB under the song's 95th-percentile frame, breaths closed, blips dropped), `place_run`
  (spreads guessed words over voiced time, line starts snap to phrase starts, runs with far
  more singing than needed keep 2.5 w/s next to their confirmed neighbour).
- `karaoke_lyrics/stage.py`: `time_lines_from_windows` drops weak anchors that would squeeze
  a run and widens the gap to the next trustworthy anchor or the end of the song; an anchor
  the aligner cannot time counts as unconfirmed; the widened gap is joint-aligned first and
  a line found there is kept only if it scores >= 0.5 and runs <= 9 w/s. Voice activity is
  computed from the 16 kHz lead. Thresholds for aligned/needs_review are unchanged.
- Tests: `tests/test_lyrics_gaps.py` (new), 4 new tests in `tests/test_lyrics_timing.py`
  (rap squeezed by a weak anchor, strong anchor kept, intro before the first anchor, cap
  without activity). `uv run pytest -m "not gpu" -q`: 168 passed, 12 deselected (run before
  phrase snapping was added; lyrics tests after it: 58 passed).
- Real song trk_rpc9kfc05fqt, re-align with the code before phrase snapping: exit 0,
  `karaoke_contracts.validate <dir> --audio` = OK, revision 0 -> 1, status needs_review,
  words at confidence 0.1: 240 -> 134, mean confidence 0.318 -> 0.414.
- Like-for-like check (same Whisper transcript, old vs new timing code, final code): old
  code squeezed lines 45-59 at 19-22 w/s into 187.4-193.1 s (today's transcript anchored
  more rap lines than the owner's original run did). New code: weak anchor at line 59
  (4 words, 1 matched, score 0.48) dropped; rap spans 169-214 s at 3.1-5.8 w/s, which
  matches the voice activity (continuous 169-214.1 s). Intro lines 0-3: before 0-2.3 s at
  up to 20 w/s, after 0.15-30.06 s over the sung phrases, 0.7-2.3 w/s.

## Before (owner's original track.json) / after (new code, like-for-like run), lines 30-62
Columns: line, start, end, words, words/s, confidence min/mean.
```
 30  144.72  149.10 n= 9 wps=  2.1 conf=0.04/0.36
| 30  144.72  149.10 n= 9 wps=  2.1 conf=0.04/0.38
 31  149.18  153.80 n= 8 wps=  1.7 conf=0.00/0.44
| 31  149.84  153.80 n= 8 wps=  2.0 conf=0.11/0.57
 32  155.06  158.66 n= 9 wps=  2.5 conf=0.05/0.42
| 32  155.06  158.64 n= 9 wps=  2.5 conf=0.05/0.43
 33  158.66  161.22 n= 6 wps=  2.3 conf=0.10/0.10
| 33  158.64  160.65 n= 6 wps=  3.0 conf=0.10/0.10
 34  161.64  163.96 n= 8 wps=  3.4 conf=0.00/0.57
| 34  161.00  163.96 n= 8 wps=  2.7 conf=0.00/0.57
 35  163.96  164.81 n=12 wps= 14.2 conf=0.10/0.10
| 35  163.96  166.19 n=12 wps=  5.4 conf=0.10/0.10
 36  164.88  169.06 n=13 wps=  3.1 conf=0.05/0.62
| 36  166.20  169.06 n=13 wps=  4.5 conf=0.00/0.61
 37  169.14  170.10 n=10 wps= 10.4 conf=0.10/0.10
| 37  169.06  171.43 n=10 wps=  4.2 conf=0.10/0.10
 38  170.10  171.15 n=11 wps= 10.5 conf=0.10/0.10
| 38  171.44  174.03 n=11 wps=  4.2 conf=0.10/0.10
 39  171.16  172.22 n=11 wps= 10.4 conf=0.10/0.10
| 39  174.06  176.84 n=11 wps=  4.0 conf=0.25/0.65
 40  172.22  173.17 n=10 wps= 10.5 conf=0.10/0.10
| 40  176.92  179.10 n=10 wps=  4.6 conf=0.14/0.47
 41  173.19  174.62 n=15 wps= 10.5 conf=0.10/0.10
| 41  179.16  181.92 n=15 wps=  5.4 conf=0.02/0.38
 42  174.63  175.10 n= 5 wps= 10.6 conf=0.10/0.10
| 42  182.08  182.94 n= 5 wps=  5.8 conf=0.31/0.65
 43  175.11  175.68 n= 6 wps= 10.6 conf=0.10/0.10
| 43  183.24  184.28 n= 6 wps=  5.8 conf=0.28/0.62
 44  175.69  176.84 n=12 wps= 10.5 conf=0.10/0.10
| 44  184.34  186.88 n=12 wps=  4.7 conf=0.00/0.45
 45  176.85  177.61 n= 8 wps= 10.5 conf=0.10/0.10
| 45  186.88  189.50 n= 8 wps=  3.1 conf=0.10/0.10
 46  177.62  178.76 n=12 wps= 10.5 conf=0.10/0.10
| 46  189.52  192.12 n=12 wps=  4.6 conf=0.00/0.48
 47  178.77  179.05 n= 3 wps= 10.8 conf=0.10/0.10
| 47  192.12  192.86 n= 3 wps=  4.1 conf=0.10/0.10
 48  179.06  180.11 n=11 wps= 10.5 conf=0.10/0.10
| 48  192.88  195.28 n=11 wps=  4.6 conf=0.00/0.46
 49  180.12  181.26 n=12 wps= 10.5 conf=0.10/0.10
| 49  195.28  198.07 n=12 wps=  4.3 conf=0.10/0.10
 50  181.28  182.04 n= 8 wps= 10.5 conf=0.10/0.10
| 50  198.10  199.95 n= 8 wps=  4.3 conf=0.10/0.10
 51  182.05  182.52 n= 5 wps= 10.6 conf=0.10/0.10
| 51  199.97  201.13 n= 5 wps=  4.3 conf=0.10/0.10
 52  182.53  183.78 n=13 wps= 10.4 conf=0.10/0.10
| 52  201.15  204.19 n=13 wps=  4.3 conf=0.10/0.10
 53  183.78  184.16 n= 4 wps= 10.6 conf=0.10/0.10
| 53  204.20  204.94 n= 4 wps=  5.4 conf=0.13/0.42
 54  184.17  185.31 n=12 wps= 10.5 conf=0.10/0.10
| 54  204.94  208.11 n=12 wps=  3.8 conf=0.10/0.10
 55  185.32  185.70 n= 4 wps= 10.6 conf=0.10/0.10
| 55  208.14  208.92 n= 4 wps=  5.1 conf=0.13/0.48
 56  185.71  186.08 n= 4 wps= 10.7 conf=0.10/0.10
| 56  209.44  210.16 n= 4 wps=  5.6 conf=0.60/0.60
 57  186.09  187.43 n=14 wps= 10.5 conf=0.10/0.10
| 57  210.42  213.76 n=14 wps=  4.2 conf=0.10/0.50
 58  187.44  187.53 n= 1 wps= 11.4 conf=0.10/0.10
| 58  213.84  214.06 n= 1 wps=  4.5 conf=0.60/0.60
 59  187.54  188.84 n= 4 wps=  3.1 conf=0.05/0.45
| 59  215.50  217.06 n= 4 wps=  2.6 conf=0.10/0.10
 60  218.10  219.46 n= 4 wps=  2.9 conf=0.02/0.24
| 60  218.10  219.46 n= 4 wps=  2.9 conf=0.01/0.24
 61  220.74  221.92 n= 3 wps=  2.5 conf=0.08/0.24
| 61  220.74  221.92 n= 3 wps=  2.5 conf=0.08/0.25
 62  222.54  226.30 n= 4 wps=  1.1 conf=0.12/0.46
| 62  222.54  226.30 n= 4 wps=  1.1 conf=0.06/0.43
```

## Final verification (2026-12-06, final code = f23e965 + ec3f4d1)
- `uv sync` for runner, `envs/sep` and `envs/lyrics`; `uv run pytest -m "not gpu" -q` in
  `pipeline/`: 169 passed, 12 deselected (3 min 56 s).
- Full re-align of a scratch copy of trk_rpc9kfc05fqt (`onlyStages: ["lyrics","finalize"]`,
  models from the main checkout, pasted text rebuilt in memory from the line texts): exit 0,
  lyrics stage 183 s, VRAM peak 4195 MB whole card (785 MB before the stage). One warning,
  `ALIGNMENT_LOW_CONFIDENCE`. `karaoke_contracts.validate <dir> --audio` = OK.
  Revision 0 -> 1, status needs_review, words at confidence 0.1: 240 -> 134 (of 456),
  mean confidence 0.318 -> 0.414. Scratch copy deleted afterwards.
- Lines 30-62 match the "after" column of the table above to the hundredth of a second
  (the full run gives the same result as the like-for-like check). Intro lines 0-3 also
  match: 0.15-2.81, 9.60-16.93, 17.90-25.51, 25.54-30.06 s at 2.3 / 1.0 / 0.7 / 1.3 w/s.
- Whole song: lines above 6 w/s 26 -> 0. Fastest line 20.8 -> 5.8 w/s (lines 42/43, both
  confirmed); fastest fully guessed line 20.8 -> 5.4 w/s (line 35).

## Still not ideal (known, not fixed)
- Line 35 (12 guessed words) sits at 5.4 w/s in 2.2 s because the anchor after it (line 36,
  13 words, mean confidence 0.61) is not weak, so the gap is not widened.
- Intro lines span instrumental pauses (line 1 runs 9.60-16.93 s, line 2 17.90-25.51 s at
  0.7 w/s): the words are spread over voiced frames, but the line boxes stretch across gaps.
- A guessed word that starts just before a pause can be very short (repair keeps >= 0.04 s).
- The owner's library copy of the song is unchanged; a re-align from the app (or a merge of
  this branch, then re-align) is needed to apply the fix to it.
