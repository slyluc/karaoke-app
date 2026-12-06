"""``run``: one song from request to finished track directory.

Each stage runs in its own child process (the ML ones in their own pinned
environment), strictly one at a time, so VRAM is released between models and a crash
or out-of-memory failure in a stage cannot take the runner down.
"""
from __future__ import annotations

import json
import shutil
import sys
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from pydantic import ValidationError

from karaoke_contracts import STAGE_ORDER, ErrorCode, PipelineRequest, Stage

from . import config
from .config import Step
from .events import Emitter
from .gpu import query_gpu
from .stageproc import ChildOutcome, kill_children_with_parent, run_child
from .state import ModelManifest, Workspace, file_digest, make_key, read_json, text_digest, write_json_atomic

# Bump a stage's number to invalidate markers written by older code.
STAGE_VERSIONS = {"ingest": 1, "separate": 1, "split_vocals": 1, "lyrics": 1, "pitch": 1, "finalize": 1}

LYRICS_WARNING_CODES = ("LRCLIB_MISS", "ALIGNMENT_LOW_CONFIDENCE", "ALIGNMENT_FAILED")


class PipelineError(Exception):
    """Ends the run with an ``error`` event."""

    def __init__(self, code: ErrorCode | str, message: str, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


def log(*parts: Any) -> None:
    print("[runner]", *parts, file=sys.stderr, flush=True)


@dataclass
class Context:
    request: PipelineRequest
    ws: Workspace
    emitter: Emitter
    models_dir: Path
    manifest: ModelManifest
    realign: bool = False
    # stage name -> (code, message) warnings raised during this run
    warnings: dict[str, list[tuple[str, str]]] = field(default_factory=dict)
    vram_peak_mb: dict[str, int] = field(default_factory=dict)

    def warn(self, stage: Stage, code: str, message: str) -> None:
        self.warnings.setdefault(stage.value, []).append((code, message))
        self.emitter.warning(code, message, stage)

    def stage_warnings(self, stage: Stage) -> list[tuple[str, str]]:
        return list(self.warnings.get(stage.value, []))


# --------------------------------------------------------------------------- helpers


def _error_from_outcome(outcome: ChildOutcome, stage: Stage) -> PipelineError:
    if outcome.fail:
        code = str(outcome.fail.get("code") or "INTERNAL")
        message = str(outcome.fail.get("message") or "This step failed.")
        retryable = bool(outcome.fail.get("retryable"))
        try:
            ErrorCode(code)
        except ValueError:
            code = "INTERNAL"
        if code == "INTERNAL":
            log(f"{stage.value} failed: {message}")
            message = f"Something went wrong while working on this song (step: {stage.value.replace('_', ' ')}). Try again; if it keeps happening, check the pipeline log."
            retryable = True
        return PipelineError(code, message, retryable=retryable)
    log(f"{stage.value} crashed: exit code {outcome.exit_code}")
    return PipelineError(
        ErrorCode.INTERNAL,
        f"A processing step stopped unexpectedly (step: {stage.value.replace('_', ' ')}). Try again.",
        retryable=True,
    )


def _pick_start(ladder: list[Step], free_mb: int | None) -> int:
    """First rung whose VRAM need fits the free memory; the last GPU rung if none does."""
    if free_mb is None:
        return 0
    last_gpu = max((i for i, step in enumerate(ladder) if step.on_gpu), default=0)
    for index, step in enumerate(ladder):
        if not step.on_gpu:
            break
        if free_mb >= step.need_mb:
            return index
    return last_gpu


def _wait_for_vram(need_mb: int) -> int | None:
    """Free VRAM in MB, after giving a just-finished process a moment to release its memory."""
    status = query_gpu()
    if status is None:
        return None
    deadline = time.monotonic() + config.vram_wait_seconds()
    while status.free_mb < need_mb and time.monotonic() < deadline:
        time.sleep(2.0)
        again = query_gpu()
        if again is None:
            break
        status = again
    return status.free_mb


def _check_model_space(models_dir: Path) -> None:
    """A model is about to be downloaded: make sure the biggest one (about 3 GB) fits."""
    try:
        free_mb = shutil.disk_usage(str(models_dir)).free / 2**20
    except OSError:
        return
    if free_mb < config.MIN_FREE_MODEL_DISK_MB:
        raise PipelineError(
            ErrorCode.DISK_FULL,
            f"A model has to be downloaded first, and there is not enough free disk space for it (about {int(free_mb)} MB left, {config.MIN_FREE_MODEL_DISK_MB} MB needed). Free up some space and try again.",
            retryable=True,
        )


class LadderExhausted(Exception):
    def __init__(self, last: ChildOutcome | None) -> None:
        super().__init__("every fallback step failed")
        self.last = last


def run_ladder(
    ctx: Context,
    stage: Stage,
    env_name: str,
    module: str,
    base_params: dict[str, Any],
    ladder: list[Step],
) -> tuple[ChildOutcome, Step]:
    """Try the rungs in order until one works.

    Steps down on an out-of-memory failure (reported by the child, or detected from a
    dead child's exit code / stderr) and on an unexplained crash of a GPU rung. Any
    other failure is raised as a ``PipelineError``.
    """
    free_mb = _wait_for_vram(ladder[0].need_mb)
    start = _pick_start(ladder, free_mb)
    if free_mb is not None:
        log(f"{stage.value}: {free_mb} MB of VRAM free; starting at '{ladder[start].label}'")
    if start > 0:
        step = ladder[start]
        ctx.warn(
            stage,
            step.warning or config.VRAM_FALLBACK,
            f"Only {free_mb} MB of graphics memory is free because other programs are using the rest, so this step starts with a lighter setting ({step.label}).",
        )

    attempt = 0
    last: ChildOutcome | None = None
    index = start
    while index < len(ladder):
        step = ladder[index]
        if index > start and step.warning and step.message:
            ctx.warn(stage, step.warning, step.message)
        attempt += 1
        params = {**base_params, **step.settings, "stage": stage.value, "attempt": attempt}
        offline = ctx.manifest.has_all(step.models)
        if not offline and index == start:
            _check_model_space(ctx.models_dir)
        outcome = _run_stage_child(ctx, stage, env_name, module, params, offline=offline, sample_vram=step.on_gpu)
        if not outcome.ok and offline and outcome.fail and outcome.fail.get("code") == "MODEL_DOWNLOAD_FAILED":
            # Listed as present but not loadable offline (for example a new language's
            # alignment model): allow the download once.
            log(f"{stage.value}: a model is missing locally, retrying with downloads allowed")
            outcome = _run_stage_child(ctx, stage, env_name, module, params, offline=False, sample_vram=step.on_gpu)
        last = outcome
        if outcome.ok:
            ctx.manifest.add(list(step.models) + list((outcome.result or {}).get("modelKeys") or []))
            return outcome, step
        if outcome.oom or (outcome.crashed and step.on_gpu):
            log(f"{stage.value}: '{step.label}' ran out of memory or crashed (exit {outcome.exit_code}); stepping down")
            index += 1
            continue
        if outcome.fail and outcome.fail.get("code") == "MODEL_DOWNLOAD_FAILED" and index > start:
            # A fallback model that is not on disk and cannot be fetched: skip this rung.
            log(f"{stage.value}: fallback '{step.label}' is not available ({outcome.fail.get('message')}); skipping it")
            index += 1
            continue
        raise _error_from_outcome(outcome, stage)
    raise LadderExhausted(last)


def _run_stage_child(
    ctx: Context,
    stage: Stage,
    env_name: str,
    module: str,
    params: dict[str, Any],
    *,
    offline: bool,
    sample_vram: bool = False,
) -> ChildOutcome:
    def on_warning(code: str, message: str) -> None:
        ctx.warn(stage, code, message)

    outcome = run_child(
        env_name,
        module,
        params,
        models_dir=ctx.models_dir,
        offline=offline,
        on_progress=ctx.emitter.progress,
        on_warning=on_warning,
        sample_vram=sample_vram,
        params_dir=ctx.ws.work,
        log_path=ctx.ws.work / "logs" / f"{stage.value}.log",
    )
    if outcome.vram_peak_mb is not None:
        ctx.vram_peak_mb[stage.value] = max(ctx.vram_peak_mb.get(stage.value, 0), outcome.vram_peak_mb)
        log(f"{stage.value}: VRAM peak {outcome.vram_peak_mb} MB (whole card; {outcome.vram_baseline_mb} MB before the stage)")
    return outcome


def _need_marker(ctx: Context, stage: Stage, wanted_by: Stage) -> dict[str, Any]:
    marker = ctx.ws.read_marker(stage.value)
    if marker is None:
        raise PipelineError(
            ErrorCode.INTERNAL,
            f"The step '{wanted_by.value.replace('_', ' ')}' cannot run yet because '{stage.value.replace('_', ' ')}' has not finished for this song. Process the whole song first.",
        )
    return marker


def _vocal_input(ctx: Context) -> Path:
    """The lead vocal audio for the lyrics and pitch stages."""
    if ctx.realign:
        lead = ctx.ws.stems / "lead.flac"
        if not lead.is_file():
            raise PipelineError(ErrorCode.INTERNAL, "This track's lead vocal file is missing, so its lyrics cannot be re-timed. Process the song again.")
        return lead
    split = ctx.ws.read_marker("split_vocals")
    if split and (split.get("result") or {}).get("backing") and ctx.ws.lead_wav.is_file():
        return ctx.ws.lead_wav
    return ctx.ws.vocals_wav


# --------------------------------------------------------------------------- stages
# Each returns (skipped, seconds) or raises PipelineError.


def stage_ingest(ctx: Context) -> bool:
    ws, request = ctx.ws, ctx.request
    source = request.job.source
    inputs: dict[str, Any] = {"v": STAGE_VERSIONS["ingest"], "kind": source.kind, "max": request.max_duration_sec}
    if source.kind == "upload":
        inputs["path"] = request.upload_path
        upload = Path(request.upload_path) if request.upload_path else None
        if upload is not None and upload.is_file():
            stat = upload.stat()
            inputs["size"], inputs["mtime"] = stat.st_size, stat.st_mtime_ns
        else:
            # The server may already have removed the upload: reuse a finished ingest of the same file.
            previous = ws.read_marker("ingest")
            if previous and (previous.get("inputs") or {}).get("path") == request.upload_path and ws.source_wav.is_file() and ws.ingest_json.is_file():
                return True
    else:
        inputs["url"] = source.url
    key = make_key("ingest", inputs)
    if ws.valid_marker("ingest", key):
        return True

    params = {
        "stage": "ingest",
        "attempt": 1,
        "workDir": str(ws.work),
        "source": {"kind": source.kind, "url": getattr(source, "url", None), "uploadPath": request.upload_path},
        "maxDurationSec": request.max_duration_sec,
        "cacheDir": str(ctx.models_dir / "yt-dlp-cache"),
    }
    started = time.monotonic()
    outcome = _run_stage_child(ctx, Stage.INGEST, "runner", "karaoke_pipeline.stages.ingest", params, offline=True)
    if not outcome.ok:
        raise _error_from_outcome(outcome, Stage.INGEST)
    outputs = [ws.rel(ws.source_wav), ws.rel(ws.ingest_json)]
    ws.write_marker("ingest", key, seconds=time.monotonic() - started, result=outcome.result or {}, outputs=outputs, warnings=ctx.stage_warnings(Stage.INGEST), inputs=inputs)
    return False


def stage_separate(ctx: Context) -> bool:
    ws = ctx.ws
    ingest = _need_marker(ctx, Stage.INGEST, Stage.SEPARATE)
    inputs = {"v": STAGE_VERSIONS["separate"], "up": ingest["runId"], "model": config.VOCAL_MODEL, "overlap": config.MDXC_OVERLAP}
    key = make_key("separate", inputs)
    if ws.valid_marker("separate", key):
        return True

    started = time.monotonic()
    base = {"input": str(ws.source_wav), "output": str(ws.vocals_wav), "modelsDir": str(ctx.models_dir), "overlap": config.MDXC_OVERLAP}
    try:
        outcome, step = run_ladder(ctx, Stage.SEPARATE, "sep", "karaoke_sep.separate", base, config.separate_ladder())
    except LadderExhausted as exc:
        raise PipelineError(
            ErrorCode.GPU_OOM,
            "The computer ran out of memory at every fallback step while separating the vocals. Close other programs that use the graphics card (games, video editors, extra browser tabs) and try again.",
            retryable=True,
        ) from exc
    result = dict(outcome.result or {})
    result["step"] = step.label
    result["vramPeakMb"] = outcome.vram_peak_mb
    result["noVocals"] = float(result.get("rmsDb", 0.0)) < config.NO_VOCALS_RMS_DB
    if result["noVocals"]:
        ctx.warn(Stage.SEPARATE, "NO_VOCALS_DETECTED", "No singing was found in this song, so it will play as an instrumental without lyrics.")
    ws.write_marker("separate", key, seconds=time.monotonic() - started, result=result, outputs=[ws.rel(ws.vocals_wav)], warnings=ctx.stage_warnings(Stage.SEPARATE), inputs=inputs)
    return False


def stage_split_vocals(ctx: Context) -> bool:
    ws = ctx.ws
    separate = _need_marker(ctx, Stage.SEPARATE, Stage.SPLIT_VOCALS)
    no_vocals = bool((separate.get("result") or {}).get("noVocals"))
    wanted = bool(ctx.request.job.options.split_backing) and not no_vocals
    inputs = {"v": STAGE_VERSIONS["split_vocals"], "up": separate["runId"], "wanted": wanted, "model": config.KARAOKE_MODEL}
    key = make_key("split_vocals", inputs)
    if ws.valid_marker("split_vocals", key):
        return True

    started = time.monotonic()
    result: dict[str, Any]
    outputs: list[str] = []
    if not wanted:
        result = {"backing": False, "reason": "no vocals" if no_vocals else "switched off for this job"}
        ctx.emitter.progress(1.0, "skipped: " + result["reason"])
    else:
        base = {"input": str(ws.vocals_wav), "output": str(ws.lead_wav), "modelsDir": str(ctx.models_dir), "overlap": config.MDXC_OVERLAP}
        try:
            outcome, step = run_ladder(ctx, Stage.SPLIT_VOCALS, "sep", "karaoke_sep.separate", base, config.split_ladder())
            result = dict(outcome.result or {})
            result.update({"backing": True, "step": step.label, "vramPeakMb": outcome.vram_peak_mb})
            outputs = [ws.rel(ws.lead_wav)]
        except (LadderExhausted, PipelineError) as exc:
            if isinstance(exc, PipelineError) and str(exc.code) in (ErrorCode.DISK_FULL.value, ErrorCode.CANCELLED.value):
                raise
            log(f"split_vocals failed, continuing without a backing stem: {exc}")
            ctx.warn(
                Stage.SPLIT_VOCALS,
                "BACKING_SPLIT_FAILED",
                "Lead and backing vocals could not be separated for this song, so all the singing is on the lead slider.",
            )
            result = {"backing": False, "reason": "failed"}
    ws.write_marker("split_vocals", key, seconds=time.monotonic() - started, result=result, outputs=outputs, warnings=ctx.stage_warnings(Stage.SPLIT_VOCALS), inputs=inputs)
    return False


def _lyrics_upstream(ctx: Context) -> tuple[str, bool, dict[str, Any]]:
    """(upstream id, no-vocals flag, ingest info) for the lyrics/pitch stages."""
    if ctx.realign:
        digest = file_digest(ctx.ws.manifest) or "missing"
        doc = read_json(ctx.ws.manifest) or {}
        info = {"title": doc.get("title"), "artist": doc.get("artist"), "durationSec": doc.get("durationSec")}
        return f"track:{digest}", False, info
    split = _need_marker(ctx, Stage.SPLIT_VOCALS, Stage.LYRICS)
    separate = _need_marker(ctx, Stage.SEPARATE, Stage.LYRICS)
    ingest = _need_marker(ctx, Stage.INGEST, Stage.LYRICS)
    return split["runId"], bool((separate.get("result") or {}).get("noVocals")), dict(ingest.get("result") or {})


def stage_lyrics(ctx: Context) -> bool:
    ws, job = ctx.ws, ctx.request.job
    upstream, no_vocals, info = _lyrics_upstream(ctx)
    title = job.title or info.get("title")
    artist = job.artist or info.get("artist")
    inputs: dict[str, Any] = {
        "v": STAGE_VERSIONS["lyrics"],
        "up": upstream,
        "text": text_digest(job.lyrics_text),
        "language": job.language,
        "lrclib": bool(job.options.use_lrclib),
        "whisper": config.WHISPER_MODEL,
    }
    synced = [{"text": line.text, "start": line.start} for line in job.synced_lines] if job.synced_lines else None
    if synced:
        inputs["synced"] = text_digest(json.dumps(synced, sort_keys=True))
    if job.options.use_lrclib:
        inputs["title"], inputs["artist"] = title, artist
    key = make_key("lyrics", inputs)
    if ws.valid_marker("lyrics", key):
        return True

    started = time.monotonic()
    empty = {"status": "none", "source": "none", "language": job.language, "lines": [], "models": {}}
    result: dict[str, Any]
    if no_vocals:
        write_json_atomic(ws.lyrics_json, empty)
        result = {"status": "none", "reason": "no vocals"}
        ctx.emitter.progress(1.0, "skipped: no vocals")
    else:
        base = {
            "input": str(_vocal_input(ctx)),
            "output": str(ws.lyrics_json),
            "modelsDir": str(ctx.models_dir),
            "language": job.language,
            "lyricsText": job.lyrics_text,
            "useLrclib": bool(job.options.use_lrclib),
            "syncedLines": synced,
            "title": title,
            "artist": artist,
            "durationSec": info.get("durationSec"),
        }
        try:
            outcome, step = run_ladder(ctx, Stage.LYRICS, "lyrics", "karaoke_lyrics.stage", base, config.lyrics_ladder())
            result = dict(outcome.result or {})
            result.update({"step": step.label, "vramPeakMb": outcome.vram_peak_mb})
        except (LadderExhausted, PipelineError) as exc:
            if isinstance(exc, PipelineError) and str(exc.code) in (ErrorCode.DISK_FULL.value, ErrorCode.CANCELLED.value):
                raise
            log(f"lyrics failed: {exc}")
            if ctx.realign:
                # Keep the lyrics the track already has rather than wiping them.
                raise PipelineError(
                    ErrorCode.ALIGNMENT_FAILED,
                    "The new lyrics could not be timed to the song. The track still has its previous lyrics.",
                    retryable=isinstance(exc, LadderExhausted),
                ) from exc
            ctx.warn(
                Stage.LYRICS,
                "ALIGNMENT_FAILED",
                "The lyrics could not be worked out for this song. It will play without lyrics; you can add them in the lyric editor.",
            )
            write_json_atomic(ws.lyrics_json, empty)
            result = {"status": "none", "reason": "failed"}
    if ctx.realign and result.get("status") == "none":
        raise PipelineError(
            ErrorCode.ALIGNMENT_FAILED,
            "The new lyrics could not be timed to the song. The track still has its previous lyrics.",
        )
    ws.write_marker("lyrics", key, seconds=time.monotonic() - started, result=result, outputs=[ws.rel(ws.lyrics_json)], warnings=ctx.stage_warnings(Stage.LYRICS), inputs=inputs)
    return False


def stage_pitch(ctx: Context) -> bool:
    ws = ctx.ws
    upstream, no_vocals, _ = _lyrics_upstream(ctx)
    wanted = bool(ctx.request.job.options.pitch) and not no_vocals
    inputs = {"v": STAGE_VERSIONS["pitch"], "up": upstream, "wanted": wanted}
    key = make_key("pitch", inputs)
    if ws.valid_marker("pitch", key):
        return True

    started = time.monotonic()
    outputs: list[str] = []
    if not wanted:
        result: dict[str, Any] = {"pitch": False, "reason": "no vocals" if no_vocals else "switched off for this job"}
        ctx.emitter.progress(1.0, "skipped: " + result["reason"])
    else:
        params = {"stage": "pitch", "attempt": 1, "input": str(_vocal_input(ctx)), "output": str(ws.pitch_json)}
        outcome = _run_stage_child(ctx, Stage.PITCH, "sep", "karaoke_sep.pitch", params, offline=True)
        if outcome.ok:
            result = dict(outcome.result or {})
            result["pitch"] = True
            outputs = [ws.rel(ws.pitch_json)]
        else:
            if outcome.fail and outcome.fail.get("code") == ErrorCode.DISK_FULL.value:
                raise _error_from_outcome(outcome, Stage.PITCH)
            log(f"pitch failed: {outcome.describe_failure()}")
            ctx.warn(Stage.PITCH, "PITCH_FAILED", "The melody of the lead vocal could not be worked out, so this song cannot be scored.")
            result = {"pitch": False, "reason": "failed"}
    ws.write_marker("pitch", key, seconds=time.monotonic() - started, result=result, outputs=outputs, warnings=ctx.stage_warnings(Stage.PITCH), inputs=inputs)
    return False


def _collect(ctx: Context, stages: list[Stage]) -> tuple[list[str], dict[str, float], dict[str, str]]:
    """Warnings, per-stage seconds and model names from the markers (this run and earlier ones)."""
    warnings: list[str] = []
    seconds: dict[str, float] = {}
    models: dict[str, str] = {}
    for stage in stages:
        marker = ctx.ws.read_marker(stage.value)
        if not marker:
            continue
        seconds[stage.value] = float(marker.get("seconds") or 0.0)
        for code, message in marker.get("warnings") or []:
            text = f"{code}: {message}"
            if text not in warnings:
                warnings.append(text)
        result = marker.get("result") or {}
        if stage in (Stage.SEPARATE, Stage.SPLIT_VOCALS) and result.get("model"):
            models[stage.value] = str(result["model"])
        if stage is Stage.LYRICS:
            for name, value in (result.get("models") or {}).items():
                models[f"lyrics.{name}" if name != "lyrics" else "lyrics"] = str(value)
        if stage is Stage.PITCH and result.get("pitch"):
            models["pitch"] = str(result.get("model") or "swift-f0")
    return warnings, seconds, models


def stage_finalize(ctx: Context) -> bool:
    ws, job, request = ctx.ws, ctx.request.job, ctx.request
    lyrics_marker = _need_marker(ctx, Stage.LYRICS, Stage.FINALIZE)

    if ctx.realign:
        inputs: dict[str, Any] = {"v": STAGE_VERSIONS["finalize"], "mode": "realign", "lyrics": lyrics_marker["runId"], "track": file_digest(ws.manifest)}
        key = make_key("finalize", inputs)
        # No skip here: a finished re-align changes track.json, which changes the key.
        warnings, seconds, models = _collect(ctx, [Stage.LYRICS])
        params = {
            "stage": "finalize",
            "attempt": 1,
            "mode": "realign",
            "trackDir": str(ws.track_dir),
            "workDir": str(ws.work),
            "trackId": request.track_id,
            "language": job.language,
            "lyricsWarnings": warnings,
            "lyricsWarningCodes": list(LYRICS_WARNING_CODES),
            "stageSec": seconds,
            "models": models,
        }
    else:
        markers = {stage: _need_marker(ctx, stage, Stage.FINALIZE) for stage in (Stage.INGEST, Stage.SEPARATE, Stage.SPLIT_VOCALS, Stage.PITCH)}
        inputs = {
            "v": STAGE_VERSIONS["finalize"],
            "mode": "full",
            "up": [markers[s]["runId"] for s in markers] + [lyrics_marker["runId"]],
            "trackId": request.track_id,
            "title": job.title,
            "artist": job.artist,
            "language": job.language,
        }
        key = make_key("finalize", inputs)
        if ws.valid_marker("finalize", key) and ws.manifest.is_file():
            return True
        warnings, seconds, models = _collect(ctx, [Stage.INGEST, Stage.SEPARATE, Stage.SPLIT_VOCALS, Stage.LYRICS, Stage.PITCH])
        ingest = markers[Stage.INGEST].get("result") or {}
        params = {
            "stage": "finalize",
            "attempt": 1,
            "mode": "full",
            "trackDir": str(ws.track_dir),
            "workDir": str(ws.work),
            "trackId": request.track_id,
            "title": job.title or ingest.get("title") or "Untitled",
            "artist": job.artist or ingest.get("artist"),
            "language": job.language,
            "source": ingest.get("source") or {"kind": job.source.kind},
            "thumbnail": ingest.get("thumbnail"),
            "hasBacking": bool((markers[Stage.SPLIT_VOCALS].get("result") or {}).get("backing")),
            "hasPitch": bool((markers[Stage.PITCH].get("result") or {}).get("pitch")),
            "warnings": warnings,
            "stageSec": seconds,
            "models": models,
        }

    started = time.monotonic()
    outcome = _run_stage_child(ctx, Stage.FINALIZE, "runner", "karaoke_pipeline.stages.finalize", params, offline=True)
    if not outcome.ok:
        raise _error_from_outcome(outcome, Stage.FINALIZE)
    outputs = [ws.rel(ws.manifest)] + list((outcome.result or {}).get("outputs") or [])
    ws.write_marker("finalize", key, seconds=time.monotonic() - started, result=outcome.result or {}, outputs=outputs, warnings=ctx.stage_warnings(Stage.FINALIZE), inputs=inputs)
    return False


STAGE_FUNCTIONS: dict[Stage, Callable[[Context], bool]] = {
    Stage.INGEST: stage_ingest,
    Stage.SEPARATE: stage_separate,
    Stage.SPLIT_VOCALS: stage_split_vocals,
    Stage.LYRICS: stage_lyrics,
    Stage.PITCH: stage_pitch,
    Stage.FINALIZE: stage_finalize,
}

# --------------------------------------------------------------------------- entry point


def _check_disk(track_dir: Path) -> None:
    try:
        free_mb = shutil.disk_usage(str(track_dir)).free / 2**20
    except OSError:
        return
    if free_mb < config.MIN_FREE_DISK_MB:
        raise PipelineError(
            ErrorCode.DISK_FULL,
            f"There is not enough free disk space to process a song (about {int(free_mb)} MB left). Delete some songs from the library or free up space, then try again.",
            retryable=True,
        )


def run(request_path: Path, workdir: Path) -> int:
    emitter = Emitter()
    try:
        return _run(request_path, workdir, emitter)
    finally:
        emitter.close()


def _run(request_path: Path, workdir: Path, emitter: Emitter) -> int:
    try:
        request = PipelineRequest.model_validate_json(Path(request_path).read_text(encoding="utf-8"))
    except (OSError, ValidationError, ValueError) as exc:
        log(f"cannot read the request: {exc}")
        emitter.error(ErrorCode.INTERNAL, "The job description for this song could not be read. Try adding the song again.", retryable=False)
        return 1

    kill_children_with_parent()
    only = request.only_stages
    stages = [stage for stage in STAGE_ORDER if only is None or stage in only]
    if not stages:
        emitter.error(ErrorCode.INTERNAL, "This job did not ask for any processing step.", retryable=False)
        return 1

    ws = Workspace(Path(workdir))
    models_dir = Path(request.models_dir)
    current: Stage | None = None
    try:
        ws.ensure()
        models_dir.mkdir(parents=True, exist_ok=True)
        for leftover in list(ws.work.glob("params-*.json")) + list(ws.work.glob("*.tmp")):
            try:  # from a run that was killed
                leftover.unlink()
            except OSError:
                pass
        heavy = {Stage.INGEST, Stage.SEPARATE, Stage.SPLIT_VOCALS}
        # A lyrics-only run on a finished track always works from stems/ + track.json,
        # because the server may have deleted work/ after the first successful run.
        realign = only is not None and not (heavy & set(stages)) and ws.manifest.is_file()
        ctx = Context(request=request, ws=ws, emitter=emitter, models_dir=models_dir, manifest=ModelManifest(models_dir), realign=realign)
        log(f"track {request.track_id}: stages {[s.value for s in stages]}{' (re-align)' if realign else ''}")
        _check_disk(ws.track_dir)

        for index, stage in enumerate(stages, start=1):
            current = stage
            emitter.stage_start(stage, index, len(stages))
            started = time.monotonic()
            skipped = STAGE_FUNCTIONS[stage](ctx)
            seconds = time.monotonic() - started
            if skipped:
                marker = ws.read_marker(stage.value) or {}
                emitter.stage_done(stage, float(marker.get("seconds") or 0.0), skipped=True)
            else:
                emitter.progress(1.0)
                emitter.stage_done(stage, seconds)
        if ctx.vram_peak_mb:
            log(f"VRAM peaks by stage (MB, whole card): {ctx.vram_peak_mb}")
            try:
                write_json_atomic(ws.work / "vram.json", ctx.vram_peak_mb)
            except OSError:
                pass
        emitter.done(request.track_id)
        return 0
    except PipelineError as exc:
        emitter.error(exc.code, exc.message, stage=current, retryable=exc.retryable)
        return 1
    except KeyboardInterrupt:
        emitter.error(ErrorCode.CANCELLED, "Processing was cancelled.", stage=current, retryable=True)
        return 1
    except OSError as exc:
        traceback.print_exc(file=sys.stderr)
        import errno

        if exc.errno == errno.ENOSPC:
            emitter.error(ErrorCode.DISK_FULL, "The disk is full. Free some space (for example by deleting songs from the library) and try again.", stage=current, retryable=True)
        else:
            emitter.error(ErrorCode.INTERNAL, "A file could not be read or written while processing this song. Try again.", stage=current, retryable=True)
        return 1
    except Exception:  # noqa: BLE001 - the server must always get a terminal event
        traceback.print_exc(file=sys.stderr)
        emitter.error(ErrorCode.INTERNAL, "Something unexpected went wrong while processing this song. Try again.", stage=current, retryable=True)
        return 1
