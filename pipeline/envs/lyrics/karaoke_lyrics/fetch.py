"""Download Whisper and alignment models into the model cache (used by ``fetch-models``)."""
from __future__ import annotations

import warnings
from typing import Any

from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    warnings.filterwarnings("ignore")
    from faster_whisper.utils import download_model

    whisper = list(params.get("whisper") or [])
    languages = list(params.get("languages") or [])
    total = max(1, len(whisper) + len(languages))
    keys: list[str] = []
    step = 0
    for name in whisper:
        io.progress(step / total, f"downloading the speech model '{name}'", force=True)
        try:
            path = download_model(name)
        except Exception as exc:  # noqa: BLE001
            raise StageFailure("MODEL_DOWNLOAD_FAILED", f"The speech model '{name}' could not be downloaded: {exc}", retryable=True) from exc
        io.log(f"whisper {name}: {path}")
        keys.append(f"whisper/{name}")
        step += 1

    skipped: list[str] = []
    for language in languages:
        io.progress(step / total, f"downloading the timing model for '{language}'", force=True)
        from whisperx.alignment import DEFAULT_ALIGN_MODELS_HF, DEFAULT_ALIGN_MODELS_TORCH, load_align_model

        if language not in DEFAULT_ALIGN_MODELS_TORCH and language not in DEFAULT_ALIGN_MODELS_HF:
            skipped.append(language)
            step += 1
            continue
        try:
            model, _ = load_align_model(language, "cpu")
            del model
        except Exception as exc:  # noqa: BLE001
            raise StageFailure("MODEL_DOWNLOAD_FAILED", f"The timing model for '{language}' could not be downloaded: {exc}", retryable=True) from exc
        keys.append(f"align/{language}")
        step += 1
    return {"modelKeys": keys, "unsupportedLanguages": skipped}


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
