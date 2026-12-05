"""NDJSON events on stdout: the only thing the server reads from a run.

Every line is one ``PipelineEvent`` built from the contract models, compact JSON,
UTF-8, flushed. Nothing else in this process writes to stdout.
"""
from __future__ import annotations

import json
import sys
import threading
import time
from typing import IO, Any

from karaoke_contracts import ErrorCode, EvDone, EvError, EvProgress, EvStageDone, EvStageStart, EvWarning, Stage

HEARTBEAT_SEC = 2.0


class Emitter:
    def __init__(self, stream: IO[str] | None = None) -> None:
        self._stream = stream if stream is not None else sys.stdout
        self._lock = threading.Lock()
        self._stage: Stage | None = None
        self._progress = 0.0
        self._message: str | None = None
        self._last_emit = time.monotonic()
        self._terminal = False
        self.warnings: list[tuple[Stage, str, str]] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._heartbeat, name="progress-heartbeat", daemon=True)
        self._thread.start()

    # -- low level

    def _write(self, model: Any) -> None:
        line = json.dumps(model.to_json_dict(), ensure_ascii=False, separators=(",", ":"))
        self._stream.write(line + "\n")
        self._stream.flush()
        self._last_emit = time.monotonic()

    def _heartbeat(self) -> None:
        """Repeat the last progress so a long silent step still shows signs of life."""
        while not self._stop.wait(0.5):
            with self._lock:
                if self._stage is None or self._terminal:
                    continue
                if time.monotonic() - self._last_emit >= HEARTBEAT_SEC:
                    try:
                        self._write(EvProgress(stage=self._stage, progress=self._progress, message=self._message))
                    except Exception:  # noqa: BLE001 - stdout closed: the server went away
                        return

    def close(self) -> None:
        self._stop.set()

    # -- events

    def stage_start(self, stage: Stage, index: int, count: int) -> None:
        with self._lock:
            self._stage, self._progress, self._message = stage, 0.0, None
            self._write(EvStageStart(stage=stage, index=index, count=count))

    def progress(self, fraction: float, message: str | None = None) -> None:
        with self._lock:
            if self._stage is None or self._terminal:
                return
            fraction = max(0.0, min(1.0, float(fraction)))
            self._progress, self._message = fraction, message
            self._write(EvProgress(stage=self._stage, progress=round(fraction, 4), message=message))

    def warning(self, code: str, message: str, stage: Stage | None = None) -> None:
        with self._lock:
            target = stage or self._stage
            if target is None or self._terminal:
                return
            self.warnings.append((target, code, message))
            self._write(EvWarning(stage=target, code=code, message=message))

    def stage_done(self, stage: Stage, seconds: float, skipped: bool = False) -> None:
        with self._lock:
            self._write(EvStageDone(stage=stage, seconds=round(max(0.0, seconds), 3), skipped=skipped))
            self._stage = None

    def done(self, track_id: str) -> None:
        with self._lock:
            if self._terminal:
                return
            self._terminal = True
            self._stage = None
            self._write(EvDone(track_id=track_id))

    def error(self, code: ErrorCode | str, message: str, *, stage: Stage | None = None, retryable: bool = False) -> None:
        with self._lock:
            if self._terminal:
                return
            self._terminal = True
            try:
                error_code = ErrorCode(code)
            except ValueError:
                error_code = ErrorCode.INTERNAL
            self._write(EvError(stage=stage if stage is not None else self._stage, code=error_code, message=message, retryable=retryable))
            self._stage = None
