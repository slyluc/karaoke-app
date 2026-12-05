"""``fetch-models``: download every model the pipeline can use, once.

After this the pipeline runs with ``HF_HUB_OFFLINE=1`` and never needs the network for
models again (YouTube downloads and the opt-in lyrics lookup are separate).
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

from . import config, paths
from .stageproc import kill_children_with_parent, run_child
from .state import ModelManifest

# Rough download sizes, for the free-space check and the progress text.
FULL_SET_GB = 9.6
MINIMAL_SET_GB = 5.5


def _say(text: str) -> None:
    print(text, file=sys.stderr, flush=True)


def main(models_dir: Path | None, *, minimal: bool, languages: list[str]) -> int:
    kill_children_with_parent()
    models_dir = Path(models_dir) if models_dir else paths.default_models_dir()
    models_dir.mkdir(parents=True, exist_ok=True)
    manifest = ModelManifest(models_dir)

    need_gb = MINIMAL_SET_GB if minimal else FULL_SET_GB
    free_gb = shutil.disk_usage(str(models_dir)).free / 2**30
    if free_gb < need_gb + 2:
        _say(f"Not enough free disk space: {free_gb:.1f} GB free, about {need_gb + 2:.0f} GB needed for the models.")
        return 1

    separation = [config.VOCAL_MODEL, config.KARAOKE_MODEL]
    whisper = [config.WHISPER_MODEL]
    if not minimal:
        separation.append(config.KARAOKE_SMALLER_MODEL)
        whisper += [config.WHISPER_SMALLER_MODEL, config.WHISPER_CPU_MODEL]
    if minimal:
        languages = languages[:1] or ["en"]

    _say(f"Downloading models into {models_dir} (about {need_gb:.1f} GB if nothing is there yet)...")
    failed = False

    def show(fraction: float, message: str | None) -> None:
        if message:
            _say(f"  {message}")

    outcome = run_child("sep", "karaoke_sep.fetch", {"stage": "fetch-sep", "attempt": 1, "modelsDir": str(models_dir), "models": separation}, models_dir=models_dir, offline=False, on_progress=show)
    if outcome.ok:
        manifest.add((outcome.result or {}).get("modelKeys") or [])
        _say(f"  separation models ready: {(outcome.result or {}).get('sizesMb')}")
    else:
        failed = True
        _say(f"  FAILED: {outcome.describe_failure()}")

    outcome = run_child("lyrics", "karaoke_lyrics.fetch", {"stage": "fetch-lyrics", "attempt": 1, "whisper": whisper, "languages": languages}, models_dir=models_dir, offline=False, on_progress=show)
    if outcome.ok:
        manifest.add((outcome.result or {}).get("modelKeys") or [])
        _say(f"  speech and timing models ready: {(outcome.result or {}).get('modelKeys')}")
        unsupported = (outcome.result or {}).get("unsupportedLanguages") or []
        if unsupported:
            _say(f"  no timing model exists for: {', '.join(unsupported)} (lyrics in these languages get approximate timing)")
    else:
        failed = True
        _say(f"  FAILED: {outcome.describe_failure()}")

    if failed:
        _say("Some models could not be downloaded. Check the internet connection and run the command again; finished downloads are kept.")
        return 1
    _say("All models are ready. The pipeline now works without downloading anything.")
    return 0
