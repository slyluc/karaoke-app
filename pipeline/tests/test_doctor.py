"""``doctor``: one DoctorReport on stdout, exit 0 only when the machine is ready."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from conftest import gpu_ready, run_cli
from karaoke_contracts import DoctorReport
from karaoke_pipeline.stageproc import run_child


def _report(stdout: bytes) -> DoctorReport:
    lines = stdout.decode("utf-8").splitlines()
    assert len(lines) == 1, "doctor must print exactly one line on stdout"
    return DoctorReport.model_validate(json.loads(lines[0]))


@pytest.mark.gpu
@pytest.mark.skipif(not gpu_ready(), reason="needs the GPU and the installed stage environments")
def test_doctor_passes_on_this_machine() -> None:
    proc = run_cli(["doctor"], timeout=600)
    report = _report(proc.stdout)
    assert proc.returncode == 0 and report.ok, [c for c in report.checks if not c.ok]
    assert report.gpu is not None and "1060" in report.gpu.name and report.gpu.vram_total_mb >= 6000
    names = {c.name: c for c in report.checks}
    for label in ("sep", "lyrics"):
        assert names[f"{label}: torch build"].detail.startswith("2.8.0+cu126")
        assert "sm_61" in names[f"{label}: torch sm_61"].detail
        assert names[f"{label}: CUDA available"].ok
    assert names["lyrics: cuDNN 9 and cuBLAS 12 DLLs"].ok
    assert "int8" in names["lyrics: ctranslate2 on CUDA (int8)"].detail
    for tool in ("ffmpeg", "ffprobe", "node (JavaScript runtime for yt-dlp)", "yt-dlp", "nvidia-smi", "disk space"):
        assert names[tool].ok, names[tool]


def test_doctor_fails_loudly_when_an_environment_is_missing(tmp_path: Path) -> None:
    missing = str(tmp_path / "no-such-env" / "python.exe")
    proc = run_cli(["doctor"], env={"KARAOKE_SEP_PYTHON": missing, "KARAOKE_LYRICS_PYTHON": missing}, timeout=600)
    report = _report(proc.stdout)
    assert proc.returncode == 1 and report.ok is False
    failed = {c.name for c in report.checks if not c.ok}
    assert {"sep environment", "lyrics environment"} <= failed
    stderr = proc.stderr.decode("utf-8", errors="replace")
    assert "NOT READY" in stderr and "sep environment" in stderr


def test_doctor_rejects_the_wrong_torch_build() -> None:
    """A CPU-only or newer torch (no sm_61 kernels) must turn the report red."""
    from karaoke_pipeline.doctor import _torch_checks

    good = {"torch": "2.8.0+cu126", "archList": ["sm_61", "sm_70"], "cudaAvailable": True, "cudaOpOk": True, "deviceName": "NVIDIA GeForce GTX 1060 6GB"}
    assert all(c.ok for c in _torch_checks("sep", good, None))
    cpu_only = {"torch": "2.8.0+cpu", "archList": [], "cudaAvailable": False, "cudaOpOk": False}
    assert [c.ok for c in _torch_checks("sep", cpu_only, None)] == [False, False, False]
    too_new = {"torch": "2.8.0+cu128", "archList": ["sm_70", "sm_75", "sm_80", "sm_86", "sm_90", "sm_100", "sm_120"], "cudaAvailable": True, "cudaOpOk": False, "cudaError": "RuntimeError: CUDA error: no kernel image is available for execution on the device"}
    checks = _torch_checks("lyrics", too_new, None)
    assert [c.ok for c in checks] == [False, False, False]
    assert "no kernel image" in checks[2].detail
    assert [c.ok for c in _torch_checks("sep", None, "could not start")] == [False]


@pytest.mark.gpu
@pytest.mark.skipif(not gpu_ready(), reason="needs the installed lyrics environment")
def test_lyrics_probe_notices_missing_cuda_dlls() -> None:
    """Without torch's lib folder on PATH the cuDNN/cuBLAS DLLs are not found by name."""
    import os

    clean_path = os.pathsep.join(p for p in os.environ.get("PATH", "").split(os.pathsep) if "torch" not in p.lower() and "nvidia" not in p.lower() and "cuda" not in p.lower())
    outcome = run_child("lyrics", "karaoke_lyrics.probe", {"stage": "doctor-lyrics", "attempt": 1}, models_dir=None, offline=True)
    assert outcome.ok and outcome.result["dllsOk"] is True
    # run_child always prepends torch's lib folder; a nonsense env name for the lookup proves the negative.
    from karaoke_pipeline import paths, stageproc

    env = stageproc.child_env("runner", None, offline=True, extra={"PATH": clean_path})
    import subprocess

    proc = subprocess.run(
        [str(paths.env_python("lyrics")), "-c", "import ctypes,sys\ntry:\n    ctypes.WinDLL('cudnn64_9.dll', winmode=0); print('found')\nexcept OSError: print('missing')"],
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )
    assert proc.stdout.strip() == "missing", proc.stdout + proc.stderr
