"""A stand-in for the real ML pipeline that honours the same command-line contract.

    python -m karaoke_contracts.fake_pipeline run --request <request.json> --workdir <dir>
    python -m karaoke_contracts.fake_pipeline doctor

It prints canned NDJSON events with small delays and, on success, copies the demo fixture
track into the work directory. The server's tests and the mock hub both use it.

The scenario comes from ``KARAOKE_FAKE_SCENARIO`` or, failing that, from a marker inside the
YouTube URL (so a frontend can trigger each outcome by pasting a link):

    success (default) | fallback | fail-download | fail-oom | hang | crash

``KARAOKE_FAKE_STEP_SEC`` sets the delay between events (default 0.25).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .base import Model
from .models import (
    STAGE_ORDER,
    DoctorCheck,
    DoctorReport,
    ErrorCode,
    EvDone,
    EvError,
    EvProgress,
    EvStageDone,
    EvStageStart,
    EvWarning,
    GpuInfo,
    PipelineRequest,
    Stage,
    Track,
    TrackSource,
)
from .paths import DEMO_TRACK_ID, fixture_track_dir

SCENARIOS = ("success", "fallback", "fail-download", "fail-oom", "hang", "crash")

# Sentinels yielded by iter_events for the two behaviours that are not events.
HANG = "__hang__"
CRASH = "__crash__"


def pick_scenario(request: PipelineRequest, env: dict[str, str] | None = None) -> str:
    env = os.environ if env is None else env
    explicit = env.get("KARAOKE_FAKE_SCENARIO", "").strip().lower()
    if explicit in SCENARIOS:
        return explicit
    url = getattr(request.job.source, "url", "") or ""
    # Longest markers first so "fail-oom" is not mistaken for something shorter.
    for name in sorted(SCENARIOS, key=len, reverse=True):
        if name != "success" and name in url.lower():
            return name
    return "success"


def iter_events(request: PipelineRequest, scenario: str = "success") -> Iterator[Model | str]:
    """Yield the events (and HANG/CRASH sentinels) of one fake run, in order."""
    stages = [s for s in STAGE_ORDER if request.only_stages is None or s in request.only_stages]
    count = len(stages)
    for index, stage in enumerate(stages, start=1):
        yield EvStageStart(stage=stage, index=index, count=count)

        if scenario == "fail-download" and stage is Stage.INGEST:
            yield EvError(stage=stage, code=ErrorCode.VIDEO_UNAVAILABLE, message="This video is not available.", retryable=False)
            return
        if scenario == "hang" and stage is Stage.SEPARATE:
            yield EvProgress(stage=stage, progress=0.1, message="chunk 1 of 20")
            yield HANG
            return
        if scenario == "crash" and stage is Stage.SEPARATE:
            yield EvProgress(stage=stage, progress=0.3, message="chunk 6 of 20")
            yield CRASH
            return

        for step in (0.25, 0.5, 0.75):
            yield EvProgress(stage=stage, progress=step, message=f"{stage.value} {int(step * 100)}%")
            if stage is Stage.SEPARATE and step == 0.5:
                if scenario == "fallback":
                    yield EvWarning(stage=stage, code="VRAM_FALLBACK", message="Out of GPU memory; retrying with segment size 256.")
                if scenario == "fail-oom":
                    yield EvError(stage=stage, code=ErrorCode.GPU_OOM, message="Ran out of GPU memory at every fallback step.", retryable=True)
                    return
        yield EvProgress(stage=stage, progress=1.0)
        yield EvStageDone(stage=stage, seconds=1.0)
    yield EvDone(track_id=request.track_id)


_VIDEO_ID_RE = re.compile(r"(?:v=|youtu\.be/|/shorts/|/embed/|/live/)([0-9A-Za-z_-]{11})(?![0-9A-Za-z_-])")


def _write_manifest(track: Track, workdir: Path) -> None:
    tmp = workdir / "track.json.tmp"
    tmp.write_text(track.to_json_str(indent=2), encoding="utf-8")
    os.replace(tmp, workdir / "track.json")


def materialize_track(request: PipelineRequest, workdir: Path, *, warnings: list[str] | None = None) -> Track:
    """Copy the demo fixture into ``workdir`` as if the pipeline had produced it.

    A partial run (``only_stages``, used by re-align) on a directory that already holds a
    track only bumps ``lyrics.revision``, as the real pipeline does.
    """
    existing = workdir / "track.json"
    if request.only_stages is not None and existing.is_file():
        track = Track.model_validate_json(existing.read_text(encoding="utf-8"))
        track.lyrics.revision += 1
        _write_manifest(track, workdir)
        return track

    source_dir = fixture_track_dir(DEMO_TRACK_ID)
    workdir.mkdir(parents=True, exist_ok=True)
    for item in source_dir.iterdir():
        target = workdir / item.name
        if item.is_dir():
            shutil.copytree(item, target, dirs_exist_ok=True)
        elif item.name != "track.json":
            shutil.copy2(item, target)

    track = Track.model_validate_json((source_dir / "track.json").read_text(encoding="utf-8"))
    job = request.job
    track.id = request.track_id
    track.created_at = datetime.now(timezone.utc)
    if job.source.kind == "youtube":
        match = _VIDEO_ID_RE.search(job.source.url)
        track.source = TrackSource(kind="youtube", url=job.source.url, video_id=match.group(1) if match else None)
        track.title = job.title or "Demo song (fake pipeline)"
    else:
        name = Path(request.upload_path).name if request.upload_path else None
        track.source = TrackSource(kind="upload", filename=name)
        track.title = job.title or (Path(name).stem if name else "Uploaded demo song")
    track.artist = job.artist or track.artist
    if not job.options.split_backing:
        track.audio.stems.backing = None
    if not job.options.pitch:
        track.pitch = None
    track.pipeline.models = {"separate": "fake", "split_vocals": "fake", "lyrics": "fake"}
    track.pipeline.warnings = list(warnings or [])
    _write_manifest(track, workdir)
    return track


def _emit(event: Model) -> None:
    sys.stdout.write(json.dumps(event.to_json_dict(), separators=(",", ":")) + "\n")
    sys.stdout.flush()


def run(request_path: Path, workdir: Path) -> int:
    request = PipelineRequest.model_validate_json(request_path.read_text(encoding="utf-8"))
    scenario = pick_scenario(request)
    step = float(os.environ.get("KARAOKE_FAKE_STEP_SEC", "0.25"))
    warnings: list[str] = []
    print(f"fake pipeline: scenario={scenario} track={request.track_id}", file=sys.stderr, flush=True)

    for event in iter_events(request, scenario):
        if event == HANG:
            while True:  # until the server kills us
                time.sleep(1)
        if event == CRASH:
            sys.stdout.write("this line is not JSON\n")
            sys.stdout.flush()
            return 3
        assert isinstance(event, Model)
        if isinstance(event, EvWarning):
            warnings.append(f"{event.code}: {event.message}")
        if isinstance(event, EvDone):
            materialize_track(request, workdir, warnings=warnings)
        _emit(event)
        if isinstance(event, EvError):
            return 1
        time.sleep(step)
    return 0


def doctor() -> int:
    report = DoctorReport(
        ok=True,
        gpu=GpuInfo(name="Fake GPU", vram_total_mb=6144, vram_free_mb=5200),
        checks=[DoctorCheck(name="fake pipeline", ok=True, detail="no real models are loaded")],
    )
    print(report.to_json_str())
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="karaoke_contracts.fake_pipeline")
    sub = parser.add_subparsers(dest="command", required=True)
    run_parser = sub.add_parser("run")
    run_parser.add_argument("--request", required=True, type=Path)
    run_parser.add_argument("--workdir", required=True, type=Path)
    sub.add_parser("doctor")
    args: Any = parser.parse_args(argv)
    if args.command == "doctor":
        return doctor()
    return run(args.request, args.workdir)


if __name__ == "__main__":
    raise SystemExit(main())
