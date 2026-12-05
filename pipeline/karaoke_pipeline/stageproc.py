"""Run one stage in its own child process and read the stage protocol from it."""
from __future__ import annotations

import collections
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from karaoke_stagekit.proto import EXIT_OOM, looks_like_oom

from . import paths
from .gpu import VramSampler

_IS_WINDOWS = os.name == "nt"
_job_handle: Any = None
# A progress-bar redraw from tqdm, e.g. " 45%|####5     | 9/20 [00:41<00:50,  4.6s/it]".
_PROGRESS_BAR = re.compile(r"\d+%\|.*\|\s*\d|(it/s|s/it|B/s)\]")


def kill_children_with_parent() -> bool:
    """Tie every process this runner starts to the runner's own lifetime (Windows).

    The runner puts itself in a job object marked "kill on close". The runner holds the
    only handle, so when the runner exits or is killed, Windows terminates whatever
    is still in the job: stage children, ffmpeg, yt-dlp. Nothing keeps the GPU busy
    after a cancelled job. Returns False when it could not be set up (not fatal: the
    server kills the whole process tree anyway).
    """
    global _job_handle
    if not _IS_WINDOWS or _job_handle is not None:
        return _job_handle is not None
    if os.environ.get("KARAOKE_NO_JOB_OBJECT") == "1":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [(name, ctypes.c_ulonglong) for name in ("r", "w", "o", "rt", "wt", "ot")]

        class BASIC_LIMIT(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class EXTENDED_LIMIT(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BASIC_LIMIT),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE

        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return False
        info = EXTENDED_LIMIT()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            kernel32.CloseHandle(job)
            return False
        if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
            kernel32.CloseHandle(job)
            return False
        _job_handle = job  # keep the handle open for the life of the process
        return True
    except Exception:  # noqa: BLE001 - never let this stop a run
        return False


def _priority_flags() -> int:
    if not _IS_WINDOWS:
        return 0
    return subprocess.BELOW_NORMAL_PRIORITY_CLASS | getattr(subprocess, "CREATE_NO_WINDOW", 0)


def child_env(env_name: str, models_dir: Path | None, *, offline: bool, extra: dict[str, str] | None = None) -> dict[str, str]:
    """Environment variables for a stage child."""
    env = dict(os.environ)
    for key in ("VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME", "UV_PROJECT", "UV_PROJECT_ENVIRONMENT"):
        env.pop(key, None)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    # Nothing may phone home or upgrade itself.
    env["HF_HUB_DISABLE_TELEMETRY"] = "1"
    env["DO_NOT_TRACK"] = "1"
    env["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
    env["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
    env["TOKENIZERS_PARALLELISM"] = "false"
    env["PYTORCH_ENABLE_MPS_FALLBACK"] = "0"
    if models_dir is not None:
        env["HF_HOME"] = str(models_dir / "huggingface")
        env["TORCH_HOME"] = str(models_dir / "torch")
        env["NLTK_DATA"] = str(models_dir / "nltk")
    if offline:
        env["HF_HUB_OFFLINE"] = "1"
        env["TRANSFORMERS_OFFLINE"] = "1"
    else:
        env.pop("HF_HUB_OFFLINE", None)
        env.pop("TRANSFORMERS_OFFLINE", None)
    if env_name in ("sep", "lyrics"):
        # ctranslate2 needs cuBLAS 12 and cuDNN 9; the DLLs ship inside torch's lib folder.
        lib = paths.torch_lib_dir(env_name)
        env["PATH"] = str(lib) + os.pathsep + env.get("PATH", "")
    if extra:
        env.update(extra)
    return env


@dataclass
class ChildOutcome:
    ok: bool
    exit_code: int | None
    result: dict[str, Any] | None = None
    fail: dict[str, Any] | None = None
    oom: bool = False
    crashed: bool = False
    seconds: float = 0.0
    stderr_tail: str = ""
    vram_peak_mb: int | None = None
    vram_baseline_mb: int | None = None
    warnings: list[tuple[str, str]] = field(default_factory=list)

    def describe_failure(self) -> str:
        if self.fail:
            return str(self.fail.get("message") or "stage failed")
        tail = self.stderr_tail.strip().splitlines()[-3:]
        return f"stage process exited with code {self.exit_code}" + (": " + " | ".join(tail) if tail else "")


def run_child(
    env_name: str,
    module: str,
    params: dict[str, Any],
    *,
    models_dir: Path | None,
    offline: bool,
    on_progress: Callable[[float, str | None], None] | None = None,
    on_warning: Callable[[str, str], None] | None = None,
    extra_env: dict[str, str] | None = None,
    sample_vram: bool = False,
    params_dir: Path | None = None,
    log_prefix: str | None = None,
    log_path: Path | None = None,
) -> ChildOutcome:
    """Run ``<env python> -m <module> --params <file>`` and wait for it.

    The child's stderr is copied to this process's stderr (without progress-bar
    redraws) and, when ``log_path`` is given, appended in full to that file.
    """
    python = paths.env_python(env_name)
    if not python.is_file():
        return ChildOutcome(
            ok=False,
            exit_code=None,
            fail={
                "kind": "error",
                "code": "INTERNAL",
                "message": f"The '{env_name}' environment is not installed ({python} is missing). Run the setup steps in pipeline/README.md.",
                "retryable": False,
            },
        )

    params_dir = params_dir or Path(tempfile.gettempdir())
    params_dir.mkdir(parents=True, exist_ok=True)
    params_path = params_dir / f"params-{params.get('stage', module.rsplit('.', 1)[-1])}-{os.getpid()}.json"
    params_path.write_text(json.dumps(params, ensure_ascii=False, indent=2), encoding="utf-8")

    cmd = [str(python), "-X", "utf8", "-m", module, "--params", str(params_path)]
    env = child_env(env_name, models_dir, offline=offline, extra=extra_env)
    prefix = log_prefix or f"[{params.get('stage', module)}] "
    tail: collections.deque[str] = collections.deque(maxlen=200)
    started = time.monotonic()

    sampler = VramSampler().start() if sample_vram else None
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=str(paths.env_dir(env_name)) if env_name != "runner" else str(paths.PIPELINE_DIR),
            creationflags=_priority_flags(),
        )
    except OSError as exc:
        if sampler:
            sampler.stop()
        return ChildOutcome(ok=False, exit_code=None, crashed=True, fail={"kind": "error", "code": "INTERNAL", "message": f"Could not start the stage process: {exc}", "retryable": True})

    log_file = None
    if log_path is not None:
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_file = open(log_path, "a", encoding="utf-8", newline="\n")
            log_file.write(f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} {module} attempt {params.get('attempt', 1)} =====\n")
        except OSError:
            log_file = None

    def pump_stderr() -> None:
        assert proc.stderr is not None
        for raw in proc.stderr:
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            # tqdm redraws with carriage returns; keep only the last segment.
            if "\r" in line:
                line = line.rsplit("\r", 1)[-1]
            tail.append(line)
            if log_file is not None:
                try:
                    log_file.write(line + "\n")
                    log_file.flush()
                except (OSError, ValueError):
                    pass
            if _PROGRESS_BAR.search(line):
                continue  # progress is reported through events; keep stderr small
            try:
                sys.stderr.write(prefix + line + "\n")
                sys.stderr.flush()
            except Exception:  # noqa: BLE001
                pass

    err_thread = threading.Thread(target=pump_stderr, name="stage-stderr", daemon=True)
    err_thread.start()

    outcome = ChildOutcome(ok=False, exit_code=None)
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            tail.append(line)
            continue
        kind = msg.get("t")
        if kind == "progress" and on_progress:
            on_progress(float(msg.get("p", 0.0)), msg.get("m"))
        elif kind == "warning":
            outcome.warnings.append((str(msg.get("code")), str(msg.get("message"))))
            if on_warning:
                on_warning(str(msg.get("code")), str(msg.get("message")))
        elif kind == "result":
            outcome.result = msg.get("data") or {}
        elif kind == "fail":
            outcome.fail = msg

    proc.wait()
    err_thread.join(timeout=10)
    if log_file is not None:
        try:
            log_file.write(f"===== exit code {proc.returncode} =====\n")
            log_file.close()
        except (OSError, ValueError):
            pass
    if sampler:
        sampler.stop()
        outcome.vram_peak_mb = sampler.peak_mb
        outcome.vram_baseline_mb = sampler.baseline_mb
    try:
        params_path.unlink()
    except OSError:
        pass

    outcome.exit_code = proc.returncode
    outcome.seconds = time.monotonic() - started
    outcome.stderr_tail = "\n".join(tail)
    if proc.returncode == 0 and outcome.result is not None and outcome.fail is None:
        outcome.ok = True
        return outcome

    if outcome.fail is not None:
        outcome.oom = outcome.fail.get("kind") == "oom" or proc.returncode == EXIT_OOM
    else:
        # Died without reporting: a native crash, a kill, or an OOM inside a library.
        outcome.crashed = True
        outcome.oom = proc.returncode == EXIT_OOM or looks_like_oom(outcome.stderr_tail)
    return outcome
