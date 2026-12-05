from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from karaoke_contracts.paths import FIXTURES_DIR

TESTS_DIR = Path(__file__).resolve().parent
ASSETS_DIR = TESTS_DIR / "assets"
PIPELINE_DIR = TESTS_DIR.parent
PROJECT_ROOT = PIPELINE_DIR.parent
DEMO_MIX = FIXTURES_DIR / "audio" / "demo_mix.flac"
SPEECH_MIX = ASSETS_DIR / "speech_mix.flac"
FAKE_YTDLP = TESTS_DIR / "fake_ytdlp.py"
MODELS_DIR = Path(os.environ.get("KARAOKE_MODELS_DIR") or (PROJECT_ROOT / "data" / "models"))


@pytest.fixture
def demo_mix() -> Path:
    assert DEMO_MIX.is_file()
    return DEMO_MIX


@pytest.fixture
def speech_mix() -> Path:
    assert SPEECH_MIX.is_file(), "run pipeline/tests/assets/make_speech_clip.py first"
    return SPEECH_MIX


@pytest.fixture
def fake_ytdlp_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, demo_mix: Path):
    """Point the ingest stage at the stub yt-dlp. Returns a function that sets the mode."""
    log = tmp_path / "ytdlp-calls.log"
    monkeypatch.setenv("KARAOKE_YTDLP_CMD", json.dumps([sys.executable, str(FAKE_YTDLP)]))
    monkeypatch.setenv("FAKE_YTDLP_MEDIA", str(demo_mix))
    monkeypatch.setenv("FAKE_YTDLP_LOG", str(log))
    monkeypatch.setenv("FAKE_YTDLP_MODE", "ok")

    def set_mode(mode: str) -> Path:
        monkeypatch.setenv("FAKE_YTDLP_MODE", mode)
        return log

    return set_mode


def run_cli(args: list[str], *, env: dict[str, str] | None = None, timeout: float = 1800) -> subprocess.CompletedProcess[bytes]:
    """Run ``python -m karaoke_pipeline <args>`` exactly as the server would (minus ``uv run``)."""
    full_env = dict(os.environ)
    full_env["PYTHONIOENCODING"] = "utf-8"
    if env:
        full_env.update(env)
    return subprocess.run(
        [sys.executable, "-m", "karaoke_pipeline", *args],
        capture_output=True,
        env=full_env,
        cwd=str(PIPELINE_DIR),
        timeout=timeout,
    )


def parse_events(stdout: bytes) -> list[Any]:
    """Every stdout line must be a valid pipeline event."""
    from karaoke_contracts import parse_pipeline_event

    events = []
    for line in stdout.decode("utf-8").splitlines():
        assert line.strip(), "blank line on stdout"
        events.append(parse_pipeline_event(line))
    return events


def write_request(path: Path, **overrides: Any) -> Path:
    request: dict[str, Any] = {
        "trackId": "trk_test00000001",
        "job": {
            "source": {"kind": "upload", "uploadId": "upl_test00000001"},
            "lyricsText": None,
            "language": "en",
            "title": None,
            "artist": None,
            "options": {"splitBacking": True, "pitch": True, "useLrclib": False},
        },
        "uploadPath": None,
        "modelsDir": str(MODELS_DIR),
        "maxDurationSec": 600,
        "onlyStages": None,
    }
    overrides = copy.deepcopy(overrides)  # callers reuse their request dicts
    job_overrides = overrides.pop("job", None)
    request.update(overrides)
    if job_overrides:
        options = job_overrides.pop("options", None)
        request["job"].update(job_overrides)
        if options:
            request["job"]["options"].update(options)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(request, indent=2), encoding="utf-8")
    return path


def gpu_ready() -> bool:
    from karaoke_pipeline import paths
    from karaoke_pipeline.gpu import query_gpu

    return query_gpu() is not None and paths.env_python("sep").is_file() and paths.env_python("lyrics").is_file()
