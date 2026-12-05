"""Download separation model files without loading them (used by ``fetch-models``)."""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    from audio_separator.separator import Separator

    models_dir = Path(params["modelsDir"]) / "audio-separator"
    models_dir.mkdir(parents=True, exist_ok=True)
    names = list(params.get("models") or [])
    separator = Separator(log_level=logging.INFO, model_file_dir=str(models_dir), output_dir=str(models_dir), info_only=True)
    done: list[str] = []
    for index, name in enumerate(names):
        io.progress(index / max(1, len(names)), f"downloading {name}", force=True)
        try:
            separator.download_model_files(name)
        except Exception as exc:  # noqa: BLE001
            raise StageFailure("MODEL_DOWNLOAD_FAILED", f"The model '{name}' could not be downloaded: {exc}", retryable=True) from exc
        if not (models_dir / name).is_file():
            raise StageFailure("MODEL_DOWNLOAD_FAILED", f"The model '{name}' was not saved to {models_dir}.", retryable=True)
        done.append(name)
    sizes = {name: round((models_dir / name).stat().st_size / 2**20, 1) for name in done}
    return {"models": done, "sizesMb": sizes, "modelKeys": [f"audio-separator/{name}" for name in done]}


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
