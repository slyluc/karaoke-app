# Agent A progress

Last updated: 2026-12-05 (session 1, resumed after a usage-limit pause)

## Milestones
- [x] A0 — environments and proof on the real GPU (report: handoffs/A-A0.json)
- [x] A1 — ingest (report: handoffs/A-A1.json; 56 tests passed, re-run after the pause)
- [x] A2 — separate + split_vocals with OOM ladder (report: handoffs/A-A2.json)
- [x] A3 — lyrics, all modes (report: handoffs/A-A3.json)
- [x] A4 — pitch and finalize (report: handoffs/A-A4.json)
- [x] A5 — run (stage processes, NDJSON, resume, onlyStages) (report: handoffs/A-A5.json)

## Current step
ALL MILESTONES COMPLETE (A0-A5). Nothing is in flight, no background process is running.
Final complete test run on the final code: `cd pipeline && uv run pytest -v -s --durations=15` -> `166 passed in 749.06s (0:12:29)`.

## Done so far
- Reports: handoffs/A-A0.json .. A-A5.json, all `complete`, no placeholders.
- Acceptance (exact commands from the brief): fixture mix and speech clip both exit 0 and pass
  `python -m karaoke_contracts.validate <dir> --audio`.
- VRAM (whole card, nvidia-smi): separate 3.1-3.6 GB, split_vocals 4.3-4.7 GB, lyrics 3.8-4.3 GB; budget 5.5 GB.
- Speed: 32 s clip in 120 s on a quiet machine; estimate for a 4-minute song about 6.3 minutes (about 95 s per song-minute).
- Disk: environments 7.1 GB, models 9.0 GB.

## Next (not part of this phase)
- Integration: first real upload / YouTube link / LRCLIB lookup; make sure the server drains the pipeline's stderr.
- Phase 3: model comparison on real songs, lyric threshold tuning, Danish check.

## A0 measurements (GTX 1060 6GB, desktop baseline ~600 MB used)
| Stage | Model / setting | Whole-card VRAM peak | Speed |
|---|---|---|---|
| separate | bs_roformer_vocals_resurrection_unwa, own segment 1536, overlap 2 | 3135 MB | 38 s per song-minute |
| separate | same, segment 256 | 1315 MB | similar |
| split_vocals | mel_band_roformer_karaoke_becruily, own segment 1101 | 4323 MB | 34 s per song-minute |
| split_vocals | same, segment 512 / 256 | 3369 / 2941 MB | same speed |
| lyrics | whisper large-v3 int8 batch 1 / 2 / 4 | 3574 / 4308 / 5583 MB | 7-11 s per 128 s (+28 s load) |
Whisper batch 4 is over the 5.5 GB budget -> default is batch 2.

## Notes for whoever continues
- Layout: `pipeline/` = light runner project (`karaoke_pipeline`); `pipeline/stagekit/` = zero-dependency shared package (`karaoke_stagekit`) installed editable into all three envs; `pipeline/envs/sep` (`karaoke_sep`), `pipeline/envs/lyrics` (`karaoke_lyrics`).
- Runner starts a stage with `<env>/.venv/Scripts/python.exe -m <module> --params <json>`; the child prints protocol JSON lines on its real stdout, everything else goes to stderr (see proto.py). Exit 3 = OOM, 4 = reported failure.
- Run things with: `cd pipeline && uv run pytest tests -q` and `uv run python -m karaoke_pipeline run --request <f> --workdir <d>`.
- Both env pyprojects need `[tool.uv] environments = [win32/AMD64]`, otherwise uv fails resolving audio-separator for macOS.
- audio-separator 0.49.1 imports `audioread` without declaring it -> added to sep env. torchvision pinned to +cu126 in both envs.
- `separate.py` sets `model_instance.normalization_threshold = inf` (the library would rescale loud stems) and uses `separate_numpy`; it forces `torch.load(map_location="cpu")` while loading and empties the CUDA cache (karaoke model peak fell from 5954 MB to ~4320 MB).
- whisperx.align needs NLTK punkt (network) -> do NOT call it; use `whisperx.alignment.get_trellis/backtrack/merge_repeats` + `load_align_model` directly, one line (window) at a time.
- PyPI `ctc-forced-aligner` is a third-party fork (deskpai) -> not installed; implement chunked-emission global forced alignment ourselves as the fallback.
- Lyrics stage plan: transcribe (whisperx pipeline, pyannote VAD from bundled asset, int8) -> free Whisper -> wav2vec2 align per segment/line. Pasted lyrics: `lyrics_text.windows_from_transcript` then align each line in its window. LRCLIB synced: windows from timestamps. Output `work/lyrics.json` = {status, source, language, lines, models}. Result should include `modelKeys` (e.g. `align/en`) for the model manifest and `models` for track.json.
- Re-align mode (onlyStages without ingest/separate/split and track.json present) reads `stems/lead.flac`; total failure there is an `error` ALIGNMENT_FAILED and leaves track.json untouched.
- yt-dlp 2026.11.23 provenance: PyPI attestation publisher = GitHub yt-dlp/yt-dlp, release.yml@refs/heads/master, sha256 matches. No GitHub request was made.
- Bash heredocs with many quotes break in this shell: write files with the Write tool.
- No background processes are needed between steps; models already downloaded are in `data/models/` (audio-separator/, huggingface/, torch/).
