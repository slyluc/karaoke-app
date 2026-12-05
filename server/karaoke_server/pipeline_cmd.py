"""How the server starts the pipeline command line (shared by the job runner and the health check)."""
from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import sys
import time
from typing import Callable

from karaoke_contracts import DoctorReport, GpuInfo, PipelineHealth
from pydantic import ValidationError

from .config import Config

log = logging.getLogger("karaoke.pipeline")


def pipeline_environment(config: Config) -> dict[str, str]:
    """Environment for a pipeline process: ours, forced to UTF-8 and unbuffered output."""
    env = dict(os.environ)
    # `uv run` exports VIRTUAL_ENV for the server's own environment; the pipeline has its own.
    env.pop("VIRTUAL_ENV", None)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    env.update(config.pipeline_env)
    return env


def creation_flags(*, below_normal: bool = True) -> int:
    """Windows process flags: own process group (our Ctrl+C does not reach it) and,
    for real work, below-normal priority so a song that is playing does not stutter."""
    if sys.platform != "win32":
        return 0
    flags = subprocess.CREATE_NEW_PROCESS_GROUP
    if below_normal:
        flags |= subprocess.BELOW_NORMAL_PRIORITY_CLASS
    return flags


class PipelineDoctor:
    """Runs ``<pipeline> doctor`` in the background and remembers the answer for /api/health."""

    def __init__(self, config: Config, *, busy: Callable[[], bool] = lambda: False) -> None:
        self._config = config
        self._busy = busy
        self._task: asyncio.Task[None] | None = None
        self._process: asyncio.subprocess.Process | None = None
        self.report: DoctorReport | None = None
        self.problem: str | None = None
        self.checked_at: float | None = None

    # ------------------------------------------------------------------ running it

    def refresh_if_stale(self) -> None:
        """Start a check unless one is running, the last is recent, or a song is being processed."""
        if not self._config.run_doctor or (self._task is not None and not self._task.done()):
            return
        if self.checked_at is not None:
            if time.monotonic() - self.checked_at < self._config.doctor_refresh_sec or self._busy():
                return
        self._task = asyncio.get_running_loop().create_task(self._run(), name="pipeline-doctor")

    async def wait(self) -> None:
        if self._task is not None:
            await asyncio.shield(self._task)

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    async def _run(self) -> None:
        config = self._config
        command = [*config.pipeline_cmd, "doctor"]
        process: asyncio.subprocess.Process | None = None
        try:
            process = await asyncio.create_subprocess_exec(
                *command,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(config.pipeline_cwd),
                env=pipeline_environment(config),
                creationflags=creation_flags(),
            )
            self._process = process
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=config.doctor_timeout_sec)
        except asyncio.TimeoutError:
            self._set_problem("The song-processing tools did not answer the start-up check in time.")
        except (OSError, ValueError) as exc:
            log.warning("pipeline doctor could not be started: %s", exc)
            self._set_problem("The song-processing tools could not be started. Check that the app is fully installed.")
        else:
            self._read_result(process.returncode, stdout, stderr)
        finally:
            if process is not None and process.returncode is None:
                from .proctree import kill_process_tree

                kill_process_tree(process.pid)
            self._process = None

    def _set_problem(self, problem: str) -> None:
        self.report, self.problem, self.checked_at = None, problem, time.monotonic()

    def _read_result(self, returncode: int | None, stdout: bytes, stderr: bytes) -> None:
        text = stdout.decode("utf-8", errors="replace").strip()
        report: DoctorReport | None = None
        for candidate in (text, *reversed(text.splitlines())):
            candidate = candidate.strip()
            if not candidate.startswith("{"):
                continue
            try:
                report = DoctorReport.model_validate_json(candidate)
                break
            except ValidationError:
                continue
        if report is None:
            tail = stderr.decode("utf-8", errors="replace").strip().splitlines()[-3:]
            log.warning("pipeline doctor gave no report (exit code %s): %s", returncode, " | ".join(tail))
            self._set_problem("The song-processing tools did not pass their start-up check.")
            return
        self.report, self.problem, self.checked_at = report, None, time.monotonic()
        log.info("pipeline doctor: ok=%s gpu=%s", report.ok, report.gpu.name if report.gpu else None)

    # ------------------------------------------------------------------ answers

    def health(self) -> PipelineHealth:
        if not self._config.run_doctor:
            return PipelineHealth(ok=True, detail="The song-processing tools are not checked on this server.")
        if self.report is not None:
            if self.report.ok:
                return PipelineHealth(ok=True, detail=None)
            failing = next((check for check in self.report.checks if not check.ok), None)
            detail = (failing.detail or failing.name) if failing else "The song-processing tools reported a problem."
            return PipelineHealth(ok=False, detail=detail)
        if self.problem is not None:
            return PipelineHealth(ok=False, detail=self.problem)
        return PipelineHealth(ok=False, detail="Still checking the song-processing tools. This takes a moment after start-up.")

    def gpu(self) -> GpuInfo | None:
        return self.report.gpu if self.report is not None else None
