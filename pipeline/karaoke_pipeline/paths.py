"""Where things live on disk."""
from __future__ import annotations

import os
import sys
from pathlib import Path

PIPELINE_DIR = Path(__file__).resolve().parent.parent
ENVS_DIR = PIPELINE_DIR / "envs"
PROJECT_ROOT = PIPELINE_DIR.parent


def env_dir(name: str) -> Path:
    return ENVS_DIR / name


def env_python(name: str) -> Path:
    """Python executable of a stage environment (``sep`` or ``lyrics``).

    ``runner`` is the light environment this process itself runs in.
    """
    if name == "runner":
        return Path(sys.executable)
    override = os.environ.get(f"KARAOKE_{name.upper()}_PYTHON")
    if override:
        return Path(override)
    if os.name == "nt":
        return env_dir(name) / ".venv" / "Scripts" / "python.exe"
    return env_dir(name) / ".venv" / "bin" / "python"


def torch_lib_dir(name: str) -> Path:
    """Folder holding torch's bundled CUDA DLLs (cuBLAS 12, cuDNN 9) in an environment."""
    return env_dir(name) / ".venv" / "Lib" / "site-packages" / "torch" / "lib"


def default_models_dir() -> Path:
    return Path(os.environ.get("KARAOKE_MODELS_DIR") or (PROJECT_ROOT / "data" / "models"))
