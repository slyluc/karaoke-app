"""Environment probe for ``doctor``: facts about torch and the separation stack."""
from __future__ import annotations

from typing import Any

from karaoke_stagekit.proto import StageIO, run_stage_main


def torch_facts() -> dict[str, Any]:
    import torch

    facts: dict[str, Any] = {
        "torch": torch.__version__,
        "cudaAvailable": bool(torch.cuda.is_available()),
        "archList": [],
        "deviceName": None,
        "capability": None,
        "cudaOpOk": False,
        "cudnnVersion": None,
        "cudnnConvOk": False,
    }
    try:
        facts["archList"] = list(torch.cuda.get_arch_list())
    except Exception as exc:  # noqa: BLE001
        facts["archListError"] = str(exc)
    if facts["cudaAvailable"]:
        try:
            facts["deviceName"] = torch.cuda.get_device_name(0)
            facts["capability"] = list(torch.cuda.get_device_capability(0))
            x = torch.randn(256, 256, device="cuda")
            y = (x @ x).sum().item()
            facts["cudaOpOk"] = y == y
            facts["cudnnVersion"] = torch.backends.cudnn.version()
            conv = torch.nn.Conv1d(4, 8, 3).cuda()
            out = conv(torch.randn(1, 4, 64, device="cuda"))
            facts["cudnnConvOk"] = bool(torch.isfinite(out).all().item())
        except Exception as exc:  # noqa: BLE001
            facts["cudaError"] = f"{type(exc).__name__}: {exc}"
    return facts


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    from importlib import metadata

    facts = torch_facts()
    for package in ("audio-separator", "swift-f0", "onnxruntime", "torchaudio"):
        try:
            facts[package] = metadata.version(package)
        except metadata.PackageNotFoundError:
            facts[package] = None
    try:
        import audio_separator.separator  # noqa: F401
        import swift_f0  # noqa: F401

        facts["importsOk"] = True
    except Exception as exc:  # noqa: BLE001
        facts["importsOk"] = False
        facts["importError"] = f"{type(exc).__name__}: {exc}"
    return facts


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
