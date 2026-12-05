"""``doctor``: prove this machine can run the pipeline, or say plainly why not."""
from __future__ import annotations

import shutil
import subprocess
import sys
from typing import Any

from karaoke_contracts import DoctorCheck, DoctorReport, GpuInfo

from . import paths
from .gpu import query_gpu
from .stageproc import run_child

REQUIRED_TORCH = "2.8.0+cu126"
REQUIRED_ARCH = "sm_61"
MIN_NODE_MAJOR = 20
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _tool_version(cmd: list[str]) -> tuple[bool, str | None]:
    exe = shutil.which(cmd[0])
    if not exe:
        return False, None
    try:
        out = subprocess.run([exe, *cmd[1:]], capture_output=True, text=True, timeout=30, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, str(exc)
    text = (out.stdout or out.stderr or "").strip().splitlines()
    return out.returncode == 0, (text[0] if text else None)


def _probe(env_name: str, module: str) -> tuple[dict[str, Any] | None, str | None]:
    outcome = run_child(env_name, module, {"stage": f"doctor-{env_name}", "attempt": 1}, models_dir=None, offline=True)
    if outcome.ok:
        return outcome.result, None
    return None, outcome.describe_failure()


def _torch_checks(label: str, facts: dict[str, Any] | None, error: str | None) -> list[DoctorCheck]:
    if facts is None:
        return [DoctorCheck(name=f"{label} environment", ok=False, detail=error or "the environment could not be started")]
    return [
        DoctorCheck(
            name=f"{label}: torch build",
            ok=facts.get("torch") == REQUIRED_TORCH,
            detail=f"{facts.get('torch')} (needs {REQUIRED_TORCH}; other builds have no kernels for the GTX 1060)",
        ),
        DoctorCheck(
            name=f"{label}: torch sm_61",
            ok=REQUIRED_ARCH in (facts.get("archList") or []),
            detail=", ".join(facts.get("archList") or []) or facts.get("archListError") or "no CUDA architectures in this torch build",
        ),
        DoctorCheck(
            name=f"{label}: CUDA available",
            ok=bool(facts.get("cudaAvailable")) and bool(facts.get("cudaOpOk")),
            detail=facts.get("cudaError") or facts.get("deviceName") or "torch cannot see a CUDA device",
        ),
    ]


def build_report() -> DoctorReport:
    checks: list[DoctorCheck] = []

    status = query_gpu()
    gpu = GpuInfo(name=status.name, vram_total_mb=status.total_mb, vram_free_mb=status.free_mb) if status else None
    checks.append(
        DoctorCheck(
            name="nvidia-smi",
            ok=status is not None,
            detail=(
                f"{status.name}, driver {status.driver}, {status.free_mb} MB free"
                if status
                else "nvidia-smi was not found or failed; is the NVIDIA driver installed?"
            ),
        )
    )

    sep, sep_err = _probe("sep", "karaoke_sep.probe")
    checks += _torch_checks("sep", sep, sep_err)
    if sep is not None:
        checks.append(
            DoctorCheck(
                name="sep: audio-separator and SwiftF0",
                ok=bool(sep.get("importsOk")),
                detail=sep.get("importError")
                or f"audio-separator {sep.get('audio-separator')}, swift-f0 {sep.get('swift-f0')}, onnxruntime {sep.get('onnxruntime')}",
            )
        )

    lyr, lyr_err = _probe("lyrics", "karaoke_lyrics.probe")
    checks += _torch_checks("lyrics", lyr, lyr_err)
    if lyr is not None:
        missing = [name for name, ok in (lyr.get("dlls") or {}).items() if not ok]
        checks.append(
            DoctorCheck(
                name="lyrics: cuDNN 9 and cuBLAS 12 DLLs",
                ok=bool(lyr.get("dllsOk")),
                detail=("missing: " + ", ".join(missing)) if missing else f"loaded from torch's lib folder (cuDNN {lyr.get('cudnnVersion')})",
            )
        )
        types = lyr.get("ct2ComputeTypes") or []
        checks.append(
            DoctorCheck(
                name="lyrics: ctranslate2 on CUDA (int8)",
                ok=bool(lyr.get("ct2CudaDevices")) and "int8" in types,
                detail=lyr.get("ct2Error") or f"ctranslate2 {lyr.get('ctranslate2')}, compute types: {', '.join(types) or 'none'}",
            )
        )
        checks.append(
            DoctorCheck(
                name="lyrics: WhisperX",
                ok=bool(lyr.get("importsOk")),
                detail=lyr.get("importError") or f"whisperx {lyr.get('whisperx')}, faster-whisper {lyr.get('faster-whisper')}",
            )
        )

    ok, detail = _tool_version(["ffmpeg", "-version"])
    checks.append(DoctorCheck(name="ffmpeg", ok=ok, detail=detail or "ffmpeg was not found on PATH"))
    ok, detail = _tool_version(["ffprobe", "-version"])
    checks.append(DoctorCheck(name="ffprobe", ok=ok, detail=detail or "ffprobe was not found on PATH"))

    ok, detail = _tool_version(["node", "--version"])
    node_ok = False
    if ok and detail:
        try:
            node_ok = int(detail.lstrip("v").split(".")[0]) >= MIN_NODE_MAJOR
        except ValueError:
            node_ok = False
    checks.append(
        DoctorCheck(
            name="node (JavaScript runtime for yt-dlp)",
            ok=node_ok,
            detail=detail if node_ok else f"{detail or 'node was not found on PATH'}; yt-dlp needs Node {MIN_NODE_MAJOR} or newer for YouTube",
        )
    )

    try:
        out = subprocess.run([sys.executable, "-m", "yt_dlp", "--version"], capture_output=True, text=True, timeout=60, creationflags=_NO_WINDOW)
        ytdlp_ok = out.returncode == 0
        ytdlp_detail = out.stdout.strip() or out.stderr.strip()[:200]
    except (OSError, subprocess.SubprocessError) as exc:
        ytdlp_ok, ytdlp_detail = False, str(exc)
    checks.append(DoctorCheck(name="yt-dlp", ok=ytdlp_ok, detail=ytdlp_detail or "yt-dlp is not installed in the pipeline environment"))

    try:
        free_gb = shutil.disk_usage(str(paths.PROJECT_ROOT)).free / 2**30
        checks.append(DoctorCheck(name="disk space", ok=free_gb >= 5.0, detail=f"{free_gb:.1f} GB free on the project drive"))
    except OSError as exc:
        checks.append(DoctorCheck(name="disk space", ok=False, detail=str(exc)))

    return DoctorReport(ok=all(c.ok for c in checks), gpu=gpu, checks=checks)


def main() -> int:
    report = build_report()
    sys.stdout.write(report.to_json_str() + "\n")
    sys.stdout.flush()
    if not report.ok:
        sys.stderr.write("\nPIPELINE DOCTOR: THIS MACHINE IS NOT READY\n")
        for check in report.checks:
            if not check.ok:
                sys.stderr.write(f"  FAILED  {check.name}: {check.detail}\n")
        sys.stderr.write("See pipeline/README.md, section 'Setup'.\n")
        sys.stderr.flush()
        return 1
    return 0
