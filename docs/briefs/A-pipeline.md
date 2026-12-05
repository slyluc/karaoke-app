# Agent A — ML pipeline (`pipeline/`)

Read `docs/briefs/COMMON.md` first. Your letter is **A**.

## Goal

A command-line pipeline that turns a YouTube link or an uploaded audio file into a finished track directory: three FLAC stems, word-timed lyrics, a pitch contour and a valid `track.json`. It must run on this machine's **NVIDIA GTX 1060 6GB** (Pascal, compute capability 6.1, driver 582.53; i5-8400, 32 GB RAM) without ever running out of VRAM unrecoverably.

The command-line contract is `contracts/README.md` section 2. The output contract is section 1. The server (another agent) will run your CLI as a subprocess and read your stdout; you never talk to it any other way.

## Shape

- `pipeline/pyproject.toml` — a light "runner" project: `karaoke_pipeline` package and CLI (`run`, `doctor`), depending on `karaoke-contracts` by path. No torch here. yt-dlp belongs to this light environment so it can be updated on its own.
- `pipeline/envs/sep/` and `pipeline/envs/lyrics/` — two separate pinned uv projects for the heavy stages. The runner starts each stage as its own child process in the right environment, one at a time, so VRAM is fully released between models and a crash cannot take the runner down.
- Stage order: `ingest`, `separate`, `split_vocals`, `lyrics`, `pitch`, `finalize` (see `docs/PLAN.md` section 4, Agent A, for what each does).

## Pinned stack (from research on 2026-12-05 — confirm each at install time)

| Item | Pin | Why |
|---|---|---|
| PyTorch | `torch==2.8.0+cu126` (and matching torchaudio) from `https://download.pytorch.org/whl/cu126` as an explicit uv index | Only the cu126 wheel line still supports this GPU. PyPI's default torch on Windows is CPU-only, and cu128+ builds have no Pascal kernels |
| `sep` env | `audio-separator[cpu]==0.49.1`, `swift-f0` | RoFormer models run in torch on CUDA even with the CPU onnxruntime extra |
| `lyrics` env | `whisperx==3.8.6` (pins `torch~=2.8.0`), `ctranslate2>=4.5` | WhisperX's own docs point at a cu128 index, which is wrong for this card: override it |
| Vocals / instrumental | `bs_roformer_vocals_resurrection_unwa.ckpt` | First pick. Alternatives if it does not fit or sounds wrong: `melband_roformer_big_beta6x.ckpt`, `model_bs_roformer_ep_317_sdr_12.9755.ckpt` |
| Lead / backing | `mel_band_roformer_karaoke_becruily.ckpt`, run on the vocal stem | Alternatives: `mel_band_roformer_karaoke_gabox_v2.ckpt`, `mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt` |
| Transcription | Whisper `large-v3`, `compute_type="int8"`, batch 4, explicit language when known | float16 is not usable on this card; float32 large does not fit |
| Alignment | WhisperX wav2vec2 (`en` default model; Danish `saattrupdan/wav2vec2-xls-r-300m-ftspeech`) | One lyric line at a time: `align()` runs each segment in a single pass, so a whole-song segment risks OOM |
| Pitch | SwiftF0 on CPU | 16 ms hop, no VRAM |
| Download | yt-dlp with `--js-runtimes node --no-playlist` | YouTube extraction needs a JavaScript runtime; Node 22 is installed |

If a pin does not resolve or does not work, choose the nearest working version, and record exactly what you used and why.

## Hardware rules

- Never use autocast or fp16 (half-precision throughput on this card is a small fraction of full precision).
- RoFormer: set `mdxc_overlap=2` (the library default makes 4–6× more passes). VRAM is controlled by `mdxc_segment_size` together with `mdxc_override_model_segment_size=True`; `mdxc_batch_size` is ignored for RoFormer.
- audio-separator has **no** out-of-memory handling. The runner must detect a stage process that died from OOM and retry it: model's own segment size → 512 → 256 → a smaller model → CPU. Whisper: batch 4 → 1 → a smaller model. Every step down emits a `warning` event (`VRAM_FALLBACK`, `MODEL_FALLBACK`, `CPU_FALLBACK`) and is recorded in `pipeline.warnings`.
- Before each GPU stage read free VRAM (`nvidia-smi`); the desktop and browser already use some of the 6 GB.
- Run stage processes at below-normal priority (`subprocess.BELOW_NORMAL_PRIORITY_CLASS`) so a song that is playing does not stutter.
- ctranslate2 needs cuBLAS 12 and cuDNN 9; the DLLs ship inside torch's `lib` folder. Put that folder on `PATH` for the lyrics stage.
- WhisperX decodes audio through the `ffmpeg` executable, which is on PATH. The installed FFmpeg is a "master" build that torchcodec cannot load, so avoid any code path that needs torchcodec.
- After the first successful model download, run with `HF_HUB_OFFLINE=1`. Always set `HF_HUB_DISABLE_TELEMETRY=1`. Nothing may auto-upgrade: this GPU's PyTorch line and driver branch are end-of-line.
- Model cache goes in the `modelsDir` given by the request (for your own tests use `data/models` under the project root). Check free disk space before big downloads and keep the total (environments plus models) under about 25 GB.

## Lyrics stage

Words come from pasted lyrics (`job.lyricsText`), from LRCLIB when `options.useLrclib` is true, or from Whisper transcription of the lead stem. Timing is always done one line at a time:

- LRCLIB synced lines → use their timestamps as padded windows and align the words inside each.
- Pasted lyrics → transcribe, match the transcript to the pasted lines (word-level sequence alignment) to get rough windows, then align the pasted text inside each window. Lines that cannot be anchored are interpolated between their neighbours and given low confidence.
- If matching fails badly, fall back to `ctc-forced-aligner`, which chunks long audio itself.
- No lyrics at all → transcription, then alignment.
- Low overall confidence sets `lyrics.status = "needs_review"`. Total failure sets `status = "none"`, `source = "none"` with a warning; the track is still produced.
- Output must satisfy the ordering and non-overlap rules in `contracts/README.md` section 1; clamp and repair timings so it always does.

LRCLIB (`GET https://lrclib.net/api/get?track_name=&artist_name=&duration=`) is opt-in only. Send a generic User-Agent such as `karaoke-app/0.1` and nothing personal. **Do not call it during this phase**: build the client and test it against a stub of the documented response shape.

## Test material — important

- **Do not download any music or video from the internet.** No live YouTube requests in this phase; the first real link will come from the user during integration.
- For plumbing use `contracts/fixtures/audio/demo_mix.flac` (synthetic tones).
- For transcription and alignment, synthesize your own clip: Windows text-to-speech (`System.Speech.Synthesis` from PowerShell) reading a few lines of text you write yourself, mixed over the fixture instrumental. That gives speech with known words. Keep generated assets under `pipeline/tests/assets/`.
- VRAM and speed measurements are valid on synthetic audio (the model's work does not depend on what the audio contains); separation *quality* will be judged later on real songs.
- yt-dlp: before pinning, confirm the PyPI release matches an official release of the `yt-dlp/yt-dlp` GitHub project (a provenance notice was seen on the 2026.11.23 PyPI release). If anything looks off, do not install it: implement ingest against yt-dlp's documented CLI, test with a stubbed subprocess, and report it. Either way, unit-test the mapping from yt-dlp failures to `ErrorCode`s (`INVALID_URL`, `VIDEO_UNAVAILABLE`, `DOWNLOAD_FAILED`, `TOO_LONG`) with stubbed output.

## Milestones

- [ ] **A0 — environments and proof on the real GPU.** Both environments installed from the cu126 index. `doctor` prints a `DoctorReport` and fails loudly unless `sm_61` is in `torch.cuda.get_arch_list()`, CUDA is available, the cuDNN DLLs load, and ffmpeg / node / yt-dlp are found. Run one separation and one transcription on a ~30 s clip **on the GPU** and record VRAM peak and seconds per minute of audio in `handoffs/A-A0.json`. If the first-choice model does not fit in about 5.5 GB, work down the fallback ladder and record what did fit. Then continue; do not wait for a review.
- [ ] **A1 — ingest.** Upload path fully working; YouTube path as described above. Normalises to 44.1 kHz stereo WAV, extracts title/artist/thumbnail, rejects playlists, live streams and anything over `maxDurationSec`.
- [ ] **A2 — separate and split_vocals**, with the OOM ladder and a test hook (for example an environment variable) that forces a fake OOM so the ladder is exercised without real memory pressure.
- [ ] **A3 — lyrics**, all modes.
- [ ] **A4 — pitch and finalize.** FLAC stems of identical length, loudness measurement, reconstruction check, `track.json` validated with `validate_track(..., check_audio=True)` and written atomically.
- [ ] **A5 — `run`.** Stage child processes, NDJSON events on stdout (and nothing else on stdout), resume from stage markers, `onlyStages` (re-align from `stems/` + `track.json` alone), safe to kill at any moment.

## Done when

- `uv run --project pipeline python -m karaoke_pipeline run --request <file> --workdir <dir>` on the fixture mix and on your speech clip produces a directory that passes `python -m karaoke_contracts.validate <dir> --audio`.
- Every stdout line of a run parses with `karaoke_contracts.parse_pipeline_event`; the last one is `done` or `error`; exit codes follow the contract.
- VRAM peak stays under budget on the 1060 (measured, recorded).
- The forced-OOM hook shows the ladder working, with the warnings in both the event stream and `pipeline.warnings`.
- Killing the process mid-stage leaves no `track.json`; running again resumes and completes.
- A re-align run (`onlyStages: ["lyrics", "finalize"]`) on a finished track updates only the lyrics and bumps `lyrics.revision`.
- `pipeline/README.md` explains setup, the commands, the environment variables and how to update yt-dlp.
