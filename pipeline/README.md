# Karaoke pipeline (`pipeline/`)

Turns a YouTube link or an uploaded audio file into a finished track directory:

```
<track dir>/
  track.json                 the manifest (contracts: Track), written last and atomically
  stems/instrumental.flac    44.1 kHz stereo 16-bit; the three stems add up to the original mix
  stems/lead.flac
  stems/backing.flac         absent when the lead/backing split was switched off or failed
  pitch.json                 lead-vocal pitch contour for scoring (absent when pitch is null)
  thumbnail.jpg              optional cover image
  work/                      intermediates and stage markers (safe to delete after a finished run)
```

Everything runs locally on this PC's **GTX 1060 6GB**. The server starts the pipeline as a
subprocess and reads its progress from stdout; nothing else connects the two.

## Setup (once)

Requirements already on this machine: Windows 11, NVIDIA driver 582.53, `uv`, Node 22 and
FFmpeg on `PATH`.

```powershell
cd "C:\Users\lucq0\Desktop\Karaoke app"

# 1. The three Python environments (about 8 GB on disk, mostly PyTorch)
uv sync --project pipeline
uv sync --project pipeline/envs/sep
uv sync --project pipeline/envs/lyrics

# 2. Check the machine. Prints a JSON report; exit code 0 means ready.
uv run --project pipeline python -m karaoke_pipeline doctor

# 3. Download the models (about 9 GB, into data\models). One time only.
uv run --project pipeline python -m karaoke_pipeline fetch-models
```

`fetch-models --minimal` fetches only the first-choice models (about 5.3 GB) and skips
the fallback models; `--languages en,da` chooses which lyric-timing models to fetch
(default: English and Danish). Models that are missing are downloaded the first time a
song needs them, so step 3 can be skipped if the PC is online while songs are processed.

### Why three environments

| Environment | Folder | What is in it |
|---|---|---|
| runner | `pipeline/` | the command line, ingest, finalize, yt-dlp. No PyTorch |
| `sep` | `pipeline/envs/sep/` | audio-separator 0.49.1 (RoFormer models), SwiftF0 |
| `lyrics` | `pipeline/envs/lyrics/` | WhisperX 3.8.6 (Whisper + wav2vec2 alignment) |

Each ML stage runs in its own process in its own environment, one at a time, so the
graphics card's memory is completely free again before the next model loads.

### Do not upgrade PyTorch

The GTX 1060 is only supported by PyTorch's **cu126** builds. Both ML environments pin
`torch==2.8.0+cu126` from `https://download.pytorch.org/whl/cu126`. A newer or a default
PyTorch installs without complaint and then cannot use this card. `doctor` checks for
exactly this (`sm_61` must be in `torch.cuda.get_arch_list()`) and fails loudly otherwise.
Do not run `uv lock --upgrade` in `envs/sep` or `envs/lyrics`.

## Commands

```
uv run --project pipeline python -m karaoke_pipeline run --request "<dir>\request.json" --workdir "<dir>"
uv run --project pipeline python -m karaoke_pipeline doctor
uv run --project pipeline python -m karaoke_pipeline fetch-models [--minimal] [--languages en,da] [--models-dir DIR]
```

### `run`

`request.json` is a `PipelineRequest` (see `contracts/README.md`, section 2).

* **stdout**: one JSON event per line and nothing else: `stage_start`, `progress`,
  `warning`, `stage_done`, then exactly one `done` or `error`. During long silent steps
  the last progress is repeated every 2 seconds.
* **stderr**: log text (model loading, library output, VRAM use per stage).
* **exit code**: 0 after `done`, 1 after `error`.

Stages, in order: `ingest`, `separate`, `split_vocals`, `lyrics`, `pitch`, `finalize`.

| Stage | What it does |
|---|---|
| ingest | Uploaded file or YouTube link -> `work/source.wav` (44.1 kHz stereo), title, artist, cover |
| separate | Vocals out of the mix (`bs_roformer_vocals_resurrection_unwa`) |
| split_vocals | Lead voice out of the vocals (`mel_band_roformer_karaoke_becruily`); the rest is the backing stem |
| lyrics | Words (pasted, LRCLIB, or Whisper `large-v3`) timed word by word with wav2vec2, one line at a time |
| pitch | Lead-vocal melody with SwiftF0 on the CPU (16 ms steps) |
| finalize | FLAC stems, loudness, "stems add up to the mix" check, validated `track.json` |

**Resume.** Every stage writes a marker in `work/markers/` after its outputs are
complete. Running the same request again reuses finished stages (`stage_done` with
`skipped: true`). If an earlier stage has to run again, the later ones follow.
When a full run rebuilds a track that already has a `track.json`, the track keeps its
`createdAt`, its `lyrics.offsetMs`, and a `lyrics.revision` that never goes down; lyric
edits made in the editor are replaced by the pipeline's lyrics.

**Killing it.** Safe at any moment. `track.json` appears only when everything it
describes is complete, and stage processes die with the runner (a Windows job object),
so nothing keeps the graphics card busy after a cancelled job.

**Re-align.** With `onlyStages: ["lyrics", "finalize"]` on a finished track, the
pipeline reads `stems/lead.flac` and `track.json` only (`work/` may be gone), replaces
the lyrics and adds 1 to `lyrics.revision`. Stems, pitch and the rest of the manifest are
untouched. If the new lyrics cannot be timed at all, the run ends with an
`ALIGNMENT_FAILED` error and the track keeps its previous lyrics.

**Things that do not stop a song** (reported as `warning` events and in
`pipeline.warnings`): no backing split (`backing: null`), lyrics that need checking
(`needs_review`) or could not be made (`none`), no pitch (`pitch: null`), no vocals found.

### `doctor`

Prints one `DoctorReport` JSON object. Checks: the NVIDIA driver, both ML environments
(PyTorch build, `sm_61`, a real CUDA operation), the cuDNN/cuBLAS DLLs that Whisper
needs, ctranslate2 on CUDA with `int8`, FFmpeg/ffprobe, Node, yt-dlp, free disk space.
Exit code 0 when everything is fine, 1 otherwise (with the failed checks on stderr).

## Graphics memory (measured on this GTX 1060)

Whole-card use (`nvidia-smi`), with the Windows desktop and a browser taking 600-900 MB
underneath:

| Stage | Setting | Peak | Speed |
|---|---|---|---|
| separate | model's own segment size (1536) | 3.1-3.4 GB | about 38 s per minute of song |
| split_vocals | model's own segment size (1101) | 4.3-4.7 GB | about 34 s per minute of song |
| lyrics | Whisper large-v3, int8, batch 2 | 3.8-4.3 GB | a few seconds per minute of song, plus 40-80 s to start |
| pitch, finalize | CPU only | 0 | a few seconds |

A 4-minute song takes roughly 6 to 7 minutes (estimated from 32 s and 128 s test clips).

Rules that are built in: full precision only (no autocast, no half precision: this card
is far slower with them), `mdxc_overlap=2`, checkpoints are read into ordinary memory
first (loading them straight onto the card needs twice the space).

**When memory runs out** the stage process is started again one step lower. Each step
down is a `warning` event:

| Stage | Steps |
|---|---|
| separate | own segment size -> 512 -> 256 (`VRAM_FALLBACK`) -> processor (`CPU_FALLBACK`) |
| split_vocals | own -> 512 -> 256 (`VRAM_FALLBACK`) -> smaller model (`MODEL_FALLBACK`) -> processor (`CPU_FALLBACK`) |
| lyrics | large-v3 batch 2 -> batch 1 (`VRAM_FALLBACK`) -> medium (`MODEL_FALLBACK`) -> small on the processor (`CPU_FALLBACK`) |

Before a GPU stage the free memory is read with `nvidia-smi`; if other programs have
taken too much, the stage starts on a lower step straight away. The processor steps are
slow (separation about 6 minutes per minute of song, the backing split about 10).

## Lyrics

* **Pasted lyrics** (`job.lyricsText`): one sung line per text line. Headings such as
  `[Chorus]` are ignored. The song is transcribed, the transcript is matched to the
  pasted lines to find where each line is sung, and the pasted words are then timed
  inside that window. Lines that cannot be found are placed between their neighbours
  with low confidence, spread over the stretches where the lead vocal is sounding and
  never faster than 6 words per second (fast rap). If a run of such lines cannot fit
  before the next found line at that rate and that line is only weakly confirmed (short,
  a poor timing score, or barely heard in the transcript), it is treated as not found
  too and the run extends to the next well-confirmed line. The rules and constants are
  in `stagekit/karaoke_stagekit/lyrics_gaps.py`.
* **LRCLIB** (`options.useLrclib`, off by default): asks `lrclib.net` for the song by
  title, artist and duration under the client name `karaoke-app/0.1`. Nothing else is
  sent. Synced lyrics give the line times directly.
* **Neither**: Whisper's transcription of the lead vocal is used.

`lyrics.status` is `aligned` when the timing model was confident, `needs_review`
otherwise, and `none` when no lyrics could be produced.

Word timing uses WhisperX's wav2vec2 models: English and Danish are fetched by default;
other languages WhisperX supports are downloaded when first needed. A language without
a timing model gets approximate timing and `needs_review`.

## For whoever runs the pipeline (the server)

* **Read stderr, or send it to a file.** The real pipeline logs far more than the stand-in
  (model loading, library chatter). If nothing drains stderr the pipe fills up and the run
  stalls.
* **One run at a time.** Two runs would fight over the same 6 GB of graphics memory.
* The track title falls back to the uploaded file's name when neither the job nor the
  file's tags give one, so keep the original file name (or pass `job.title`).
* `work/` can be deleted after `done`. Keeping it makes a later full re-run of the same
  request instant; re-align never needs it.
* Each stage also leaves its full log in `work/logs/<stage>.log`.

## What has not been tried yet

No real song, no real YouTube link and no real LRCLIB request has gone through this
pipeline: the first phase used synthetic tones and a text-to-speech clip only. Separation
quality, lyric accuracy on singing, and the YouTube download path are to be checked with
real material during integration.

## Environment variables

| Variable | Meaning |
|---|---|
| `KARAOKE_MODELS_DIR` | Default model folder for `fetch-models` and the tests (a run takes it from `request.modelsDir`) |
| `KARAOKE_SEPARATE_MODEL`, `KARAOKE_SPLIT_MODEL`, `KARAOKE_WHISPER_MODEL` | Replace a first-choice model (for comparing models on real songs) |
| `KARAOKE_CPU_FALLBACK=off` | Remove the slow processor steps from the fallback ladders |
| `KARAOKE_VRAM_WAIT_SEC` | How long to wait for graphics memory to free up before a GPU stage (default 20) |
| `KARAOKE_FORCE_OOM` | **Test hook.** `stage:count[:mode]`, comma separated. `separate:2` makes the first two attempts of `separate` fail with a fake out-of-memory error; mode `hard` makes the process die like a native crash. Example: `separate:2,lyrics:1:hard` |
| `KARAOKE_YTDLP_CMD` | **Test hook.** JSON list that replaces the yt-dlp command |
| `KARAOKE_LRCLIB_STUB` | **Test hook.** JSON file `{"status": 200, "body": {...}}` used instead of calling LRCLIB |
| `KARAOKE_LRCLIB_URL` | Base address of the lyrics service (default `https://lrclib.net`) |
| `KARAOKE_SEP_PYTHON`, `KARAOKE_LYRICS_PYTHON` | Python executable of a stage environment, if it is not in `envs/<name>/.venv` |
| `KARAOKE_NO_JOB_OBJECT=1` | Do not tie stage processes to the runner with a Windows job object |

Set by the pipeline for its stage processes: `HF_HUB_DISABLE_TELEMETRY=1`,
`DO_NOT_TRACK=1`, `HF_HOME`/`TORCH_HOME` inside the model folder, and
`HF_HUB_OFFLINE=1` whenever the models a stage needs are already on disk.

## Updating yt-dlp

YouTube changes often, and yt-dlp is the part that has to keep up. It lives in the light
runner environment so it can be updated without touching the ML environments:

```powershell
cd "C:\Users\lucq0\Desktop\Karaoke app\pipeline"
uv lock --upgrade-package yt-dlp --upgrade-package yt-dlp-ejs
uv sync
uv run python -m yt_dlp --version
```

If `pyproject.toml` pins an exact version (`yt-dlp[default]==...`), raise the pin first.
Before trusting a new release, check that PyPI shows it as published from the
`yt-dlp/yt-dlp` GitHub repository (the "Provenance" section of the file's page on
pypi.org). Uploading an audio file always works, whatever YouTube does.

YouTube extraction needs a JavaScript runtime; the pipeline passes
`--js-runtimes node`, so Node must be on `PATH`.

## Tests

```powershell
cd "C:\Users\lucq0\Desktop\Karaoke app\pipeline"
uv run pytest -m "not gpu" -q     # about three minutes, no graphics card needed
uv run pytest -m gpu -q           # full runs on the real card, about 25 minutes
```

No test downloads music or talks to YouTube or LRCLIB: the audio is the contracts
fixture and a clip made with Windows text-to-speech
(`tests/assets/make_speech_clip.py`); yt-dlp and LRCLIB are replaced by stubs.

## Layout

```
pipeline/
  pyproject.toml              runner environment
  karaoke_pipeline/           cli, runner, doctor, events, stage process handling
    stages/ingest.py          runs in the runner environment
    stages/finalize.py
  stagekit/karaoke_stagekit/  dependency-free code shared by all three environments
                              (stage protocol, lyric text logic, LRCLIB client)
  envs/sep/                   pinned environment + karaoke_sep (separate, pitch)
  envs/lyrics/                pinned environment + karaoke_lyrics (lyrics stage)
  tests/
```
