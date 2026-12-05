"""Environment probe for ``doctor``: torch, ctranslate2 and the CUDA DLLs it needs."""
from __future__ import annotations

import os
from typing import Any

from karaoke_stagekit.proto import StageIO, run_stage_main

# ctranslate2 loads these by name; they ship inside torch's lib folder, which the
# runner puts on PATH for this environment.
REQUIRED_DLLS = ("cublas64_12.dll", "cublasLt64_12.dll", "cudnn64_9.dll", "cudnn_ops64_9.dll", "cudnn_cnn64_9.dll")


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    from importlib import metadata

    facts: dict[str, Any] = {"dlls": {}, "dllsOk": True}
    # Check the DLLs *before* importing torch (which would preload them and hide a
    # missing PATH entry). winmode=0 = the standard Windows search order, PATH included.
    if os.name == "nt":
        import ctypes

        for name in REQUIRED_DLLS:
            try:
                ctypes.WinDLL(name, winmode=0)
                facts["dlls"][name] = True
            except OSError as exc:
                facts["dlls"][name] = False
                facts["dllsOk"] = False
                facts.setdefault("dllErrors", []).append(f"{name}: {exc}")

    import torch

    facts.update(
        {
            "torch": torch.__version__,
            "cudaAvailable": bool(torch.cuda.is_available()),
            "archList": [],
            "deviceName": None,
            "cudaOpOk": False,
        }
    )
    try:
        facts["archList"] = list(torch.cuda.get_arch_list())
    except Exception as exc:  # noqa: BLE001
        facts["archListError"] = str(exc)
    if facts["cudaAvailable"]:
        try:
            facts["deviceName"] = torch.cuda.get_device_name(0)
            x = torch.randn(256, 256, device="cuda")
            y = (x @ x).sum().item()
            facts["cudaOpOk"] = y == y
            facts["cudnnVersion"] = torch.backends.cudnn.version()
        except Exception as exc:  # noqa: BLE001
            facts["cudaError"] = f"{type(exc).__name__}: {exc}"

    try:
        import ctranslate2

        facts["ctranslate2"] = ctranslate2.__version__
        facts["ct2CudaDevices"] = int(ctranslate2.get_cuda_device_count())
        facts["ct2ComputeTypes"] = sorted(ctranslate2.get_supported_compute_types("cuda")) if facts["ct2CudaDevices"] else []
    except Exception as exc:  # noqa: BLE001
        facts["ctranslate2"] = None
        facts["ct2Error"] = f"{type(exc).__name__}: {exc}"

    for package in ("whisperx", "faster-whisper", "torchaudio", "transformers"):
        try:
            facts[package] = metadata.version(package)
        except metadata.PackageNotFoundError:
            facts[package] = None
    try:
        import warnings

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            import whisperx  # noqa: F401
        facts["importsOk"] = True
    except Exception as exc:  # noqa: BLE001
        facts["importsOk"] = False
        facts["importError"] = f"{type(exc).__name__}: {exc}"
    return facts


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
