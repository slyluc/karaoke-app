"""GPU facts from ``nvidia-smi`` (no torch in this environment)."""
from __future__ import annotations

import shutil
import subprocess
import threading
from dataclasses import dataclass

_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


@dataclass
class GpuStatus:
    name: str
    driver: str
    total_mb: int
    free_mb: int
    used_mb: int


def nvidia_smi_path() -> str | None:
    return shutil.which("nvidia-smi")


def query_gpu(timeout: float = 10.0) -> GpuStatus | None:
    """Return the first GPU's status, or None when nvidia-smi is missing or fails."""
    exe = nvidia_smi_path()
    if not exe:
        return None
    try:
        out = subprocess.run(
            [exe, "--query-gpu=name,driver_version,memory.total,memory.free,memory.used", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0 or not out.stdout.strip():
        return None
    parts = [p.strip() for p in out.stdout.strip().splitlines()[0].split(",")]
    try:
        return GpuStatus(name=parts[0], driver=parts[1], total_mb=int(float(parts[2])), free_mb=int(float(parts[3])), used_mb=int(float(parts[4])))
    except (IndexError, ValueError):
        return None


class VramSampler:
    """Polls ``nvidia-smi`` in a thread and remembers the highest "memory used" figure.

    The figure is for the whole card (desktop and browser included), which is what
    matters for staying inside 6 GB.
    """

    def __init__(self, interval: float = 0.5) -> None:
        self.interval = interval
        self.baseline_mb: int | None = None
        self.peak_mb: int | None = None
        self.samples = 0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> "VramSampler":
        first = query_gpu()
        if first is None:
            return self
        self.baseline_mb = first.used_mb
        self.peak_mb = first.used_mb
        self._thread = threading.Thread(target=self._loop, name="vram-sampler", daemon=True)
        self._thread.start()
        return self

    def _loop(self) -> None:
        while not self._stop.wait(self.interval):
            status = query_gpu(timeout=5.0)
            if status is not None:
                self.samples += 1
                if self.peak_mb is None or status.used_mb > self.peak_mb:
                    self.peak_mb = status.used_mb

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=10)
            self._thread = None

    def __enter__(self) -> "VramSampler":
        return self.start()

    def __exit__(self, *exc: object) -> None:
        self.stop()
