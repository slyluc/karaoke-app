"""The private protocol between the pipeline runner and one stage child process.

A stage child is started as::

    <env python> -m <module> --params "<file.json>"

It reports back with one JSON object per line on its *real* stdout:

    {"t": "progress", "p": 0.35, "m": "chunk 7 of 20"}
    {"t": "warning", "code": "LRCLIB_MISS", "message": "..."}
    {"t": "result", "data": {...}}                      exactly once, on success
    {"t": "fail", "kind": "oom" | "error", "code": "GPU_OOM", "message": "...", "retryable": true}

Everything else a library prints to stdout is redirected to stderr, so the protocol
stream stays clean. Exit codes: 0 success, ``EXIT_OOM`` out of GPU memory,
``EXIT_FAILED`` a reported failure, anything else a crash.
"""
from __future__ import annotations

import argparse
import errno
import json
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Any, Callable

EXIT_OK = 0
EXIT_OOM = 3
EXIT_FAILED = 4

# Substrings (lower case) that identify an out-of-memory failure in an exception
# message or in the tail of a dead child's stderr.
OOM_MARKERS: tuple[str, ...] = (
    "cuda out of memory",
    "cuda error: out of memory",
    "out of memory",
    "cudnn_status_alloc_failed",
    "cudnn_status_internal_error_host_allocation_failed",
    "cublas_status_alloc_failed",
    "failed to allocate memory",
    "unable to allocate",  # numpy / host memory
    "std::bad_alloc",
    "not enough memory",
    "defaultcpuallocator",
)

FORCE_OOM_ENV = "KARAOKE_FORCE_OOM"


def looks_like_oom(text: str) -> bool:
    low = text.lower()
    return any(marker in low for marker in OOM_MARKERS)


def parse_force_oom(value: str | None) -> dict[str, tuple[int, str]]:
    """Parse ``KARAOKE_FORCE_OOM``.

    Format: ``stage:count[:mode]`` items separated by commas, for example
    ``separate:2`` (the first two attempts of ``separate`` fail with a fake
    out-of-memory error) or ``separate:99,lyrics:1:hard``.

    ``mode`` is ``soft`` (default: the child raises an exception that mentions
    CUDA out of memory, as torch does) or ``hard`` (the child prints the message on
    stderr and dies without reporting, as a native crash would).
    """
    out: dict[str, tuple[int, str]] = {}
    if not value:
        return out
    for item in value.split(","):
        parts = [p.strip() for p in item.strip().split(":")]
        if not parts or not parts[0]:
            continue
        stage = parts[0]
        try:
            count = int(parts[1]) if len(parts) > 1 and parts[1] else 1
        except ValueError:
            count = 1
        mode = parts[2].lower() if len(parts) > 2 and parts[2] else "soft"
        out[stage] = (count, mode if mode in ("soft", "hard") else "soft")
    return out


class StageFailure(Exception):
    """A failure the stage wants reported with a specific error code."""

    def __init__(self, code: str, message: str, *, retryable: bool = False, kind: str = "error") -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.kind = kind


class StageIO:
    """Child-side handle on the protocol stream."""

    def __init__(self) -> None:
        # Keep the real stdout for the protocol; send everything else to stderr.
        sys.stdout.flush()
        proto_fd = os.dup(1)
        os.dup2(2, 1)
        self._proto = os.fdopen(proto_fd, "w", encoding="utf-8", newline="\n")
        sys.stdout = sys.stderr
        for stream in (sys.stderr,):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
            except Exception:  # pragma: no cover - best effort
                pass
        self._last_progress = 0.0
        self._last_progress_at = 0.0

    def _send(self, obj: dict[str, Any]) -> None:
        self._proto.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        self._proto.flush()

    def progress(self, fraction: float, message: str | None = None, *, force: bool = False) -> None:
        fraction = 0.0 if fraction != fraction else max(0.0, min(1.0, float(fraction)))
        now = time.monotonic()
        # Throttle: at most about four lines a second unless forced.
        if not force and now - self._last_progress_at < 0.25 and fraction < 1.0:
            return
        self._last_progress = fraction
        self._last_progress_at = now
        self._send({"t": "progress", "p": round(fraction, 4), "m": message})

    def warning(self, code: str, message: str) -> None:
        self._send({"t": "warning", "code": code, "message": message})

    def result(self, data: dict[str, Any]) -> None:
        self._send({"t": "result", "data": data})

    def fail(self, kind: str, code: str, message: str, *, retryable: bool = False) -> None:
        self._send({"t": "fail", "kind": kind, "code": code, "message": message, "retryable": retryable})

    @staticmethod
    def log(*parts: Any) -> None:
        print(*parts, file=sys.stderr, flush=True)


def _maybe_force_oom(params: dict[str, Any]) -> None:
    stage = str(params.get("stage", ""))
    attempt = int(params.get("attempt", 1))
    forced = parse_force_oom(os.environ.get(FORCE_OOM_ENV))
    if stage not in forced:
        return
    count, mode = forced[stage]
    if attempt > count:
        return
    message = f"CUDA out of memory. (simulated by {FORCE_OOM_ENV} for stage {stage}, attempt {attempt})"
    if mode == "hard":
        sys.stderr.write(f"RuntimeError: {message}\n")
        sys.stderr.flush()
        os._exit(1)
    raise RuntimeError(message)


def run_stage_main(fn: Callable[[dict[str, Any], StageIO], dict[str, Any] | None], argv: list[str] | None = None) -> int:
    """Entry point wrapper used by every stage module's ``__main__``."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True, type=Path)
    args = parser.parse_args(argv)
    io = StageIO()
    try:
        params = json.loads(args.params.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        io.fail("error", "INTERNAL", f"Could not read the stage parameters: {exc}")
        return EXIT_FAILED

    try:
        _maybe_force_oom(params)
        data = fn(params, io) or {}
        io.result(data)
        return EXIT_OK
    except StageFailure as failure:
        traceback.print_exc(file=sys.stderr)
        io.fail(failure.kind, failure.code, failure.message, retryable=failure.retryable)
        return EXIT_OOM if failure.kind == "oom" else EXIT_FAILED
    except OSError as exc:
        traceback.print_exc(file=sys.stderr)
        if exc.errno == errno.ENOSPC or getattr(exc, "winerror", None) in (39, 112):
            io.fail("error", "DISK_FULL", "The disk is full. Free some space (for example by deleting songs from the library) and try again.", retryable=True)
            return EXIT_FAILED
        text = f"{type(exc).__name__}: {exc}"
        if looks_like_oom(text):
            io.fail("oom", "GPU_OOM", text[:500], retryable=True)
            return EXIT_OOM
        io.fail("error", "INTERNAL", text[:500], retryable=False)
        return EXIT_FAILED
    except MemoryError as exc:
        traceback.print_exc(file=sys.stderr)
        io.fail("oom", "GPU_OOM", f"Ran out of memory: {exc}", retryable=True)
        return EXIT_OOM
    except BaseException as exc:  # noqa: BLE001 - includes KeyboardInterrupt on purpose
        traceback.print_exc(file=sys.stderr)
        text = f"{type(exc).__name__}: {exc}"
        if type(exc).__name__ == "OutOfMemoryError" or looks_like_oom(text):
            io.fail("oom", "GPU_OOM", text[:500], retryable=True)
            return EXIT_OOM
        io.fail("error", "INTERNAL", text[:500], retryable=False)
        return EXIT_FAILED
