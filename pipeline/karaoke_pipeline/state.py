"""Work directory layout, stage markers and the model manifest.

A stage marker (``work/markers/<stage>.json``) is written only after that stage's
outputs are complete, and records a key derived from the stage's inputs. A later run
reuses the stage when the key still matches and the outputs are still there.
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import time
from pathlib import Path
from typing import Any


def write_json_atomic(path: Path, data: Any, *, indent: int | None = 2) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=indent)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def read_json(path: Path) -> Any | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def make_key(stage: str, inputs: dict[str, Any]) -> str:
    blob = json.dumps({"stage": stage, "inputs": inputs}, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:32]


def text_digest(text: str | None) -> str | None:
    if text is None:
        return None
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def file_digest(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:16]
    except OSError:
        return None


class Workspace:
    """Paths inside one track directory."""

    def __init__(self, track_dir: Path) -> None:
        self.track_dir = track_dir
        self.work = track_dir / "work"
        self.markers = self.work / "markers"
        self.stems = track_dir / "stems"
        self.manifest = track_dir / "track.json"

    def ensure(self) -> None:
        self.markers.mkdir(parents=True, exist_ok=True)

    # -- intermediates
    @property
    def source_wav(self) -> Path:
        return self.work / "source.wav"

    @property
    def ingest_json(self) -> Path:
        return self.work / "ingest.json"

    @property
    def vocals_wav(self) -> Path:
        return self.work / "vocals.wav"

    @property
    def lead_wav(self) -> Path:
        return self.work / "lead.wav"

    @property
    def lyrics_json(self) -> Path:
        return self.work / "lyrics.json"

    @property
    def pitch_json(self) -> Path:
        return self.work / "pitch.json"

    # -- markers
    def marker_path(self, stage: str) -> Path:
        return self.markers / f"{stage}.json"

    def read_marker(self, stage: str) -> dict[str, Any] | None:
        data = read_json(self.marker_path(stage))
        return data if isinstance(data, dict) and data.get("stage") == stage else None

    def valid_marker(self, stage: str, key: str) -> dict[str, Any] | None:
        """The stage's marker when its key matches and every recorded output still exists."""
        marker = self.read_marker(stage)
        if not marker or marker.get("key") != key:
            return None
        for rel in marker.get("outputs") or []:
            if not (self.track_dir / rel).is_file():
                return None
        return marker

    def write_marker(
        self,
        stage: str,
        key: str,
        *,
        seconds: float,
        result: dict[str, Any],
        outputs: list[str],
        warnings: list[tuple[str, str]],
        inputs: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        marker = {
            "stage": stage,
            "key": key,
            "runId": secrets.token_hex(8),
            "seconds": round(seconds, 3),
            "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "inputs": inputs or {},
            "outputs": outputs,
            "result": result,
            "warnings": [list(w) for w in warnings],
        }
        write_json_atomic(self.marker_path(stage), marker)
        return marker

    def clear_marker(self, stage: str) -> None:
        try:
            self.marker_path(stage).unlink()
        except OSError:
            pass

    def rel(self, path: Path) -> str:
        return path.relative_to(self.track_dir).as_posix()


class ModelManifest:
    """Remembers which models have been loaded successfully from ``modelsDir``.

    Once a model is listed, stages that need only listed models run with
    ``HF_HUB_OFFLINE=1`` so nothing is fetched or upgraded behind the user's back.
    """

    def __init__(self, models_dir: Path) -> None:
        self.path = models_dir / "karaoke-models.json"

    def _load(self) -> dict[str, Any]:
        data = read_json(self.path)
        return data if isinstance(data, dict) else {}

    def has_all(self, keys: tuple[str, ...] | list[str]) -> bool:
        if not keys:
            return True
        data = self._load()
        return all(key in data for key in keys)

    def add(self, keys: list[str] | tuple[str, ...]) -> None:
        keys = [k for k in keys if k]
        if not keys:
            return
        data = self._load()
        changed = False
        for key in keys:
            if key not in data:
                data[key] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                changed = True
        if changed:
            try:
                write_json_atomic(self.path, data)
            except OSError:
                pass
