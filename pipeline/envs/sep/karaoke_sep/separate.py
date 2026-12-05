"""RoFormer separation of one audio file into its "vocals" stem.

Used for two pipeline stages:

* ``separate``      mix        -> vocals   (the instrumental is derived later as mix - vocals)
* ``split_vocals``  vocal stem -> lead     (the backing is derived later as vocals - lead)

Parameters (JSON file given with ``--params``)::

    {
      "stage": "separate", "attempt": 1,
      "input": "<wav>", "output": "<float32 wav to write>",
      "model": "bs_roformer_vocals_resurrection_unwa.ckpt",
      "modelsDir": "<dir>",
      "segmentSize": null | 512 | 256,     null = the model's own segment size
      "device": "cuda" | "cpu",
      "overlap": 2
    }

Hardware rules for the GTX 1060 are enforced here: float32 only (no autocast, no fp16,
no torch.compile), ``mdxc_overlap=2``.
"""
from __future__ import annotations

import math
import os
import time
from pathlib import Path
from typing import Any

from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main


def _models_subdir(models_dir: str) -> Path:
    path = Path(models_dir) / "audio-separator"
    path.mkdir(parents=True, exist_ok=True)
    return path


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    device = params.get("device", "cuda")
    if device == "cpu":
        # Hide the card before torch initialises CUDA. (An empty value would not do:
        # on Windows that removes the variable instead of setting it.)
        os.environ["CUDA_VISIBLE_DEVICES"] = "-1"

    import numpy as np
    import soundfile as sf
    import torch

    if device == "cpu":
        # audio-separator picks its device from this call alone; make the answer certain.
        torch.cuda.is_available = lambda: False  # type: ignore[assignment]

    if device == "cuda" and not torch.cuda.is_available():
        raise StageFailure(
            "GPU_UNAVAILABLE",
            "The graphics card could not be used for separating the song. Run the pipeline 'doctor' command for details.",
            retryable=False,
        )

    import logging

    from audio_separator.separator import Separator
    from audio_separator.separator.architectures import mdxc_separator

    model = params["model"]
    segment_size = params.get("segmentSize")
    overlap = int(params.get("overlap", 2))
    input_path = Path(params["input"])
    output_path = Path(params["output"])
    models_dir = _models_subdir(params["modelsDir"])

    # ---- progress: audio-separator only shows a tqdm bar, so wrap it.
    progress_span = (0.10, 0.95)

    def reporting_tqdm(iterable, *args, **kwargs):  # noqa: ANN001
        items = list(iterable)
        total = max(len(items), 1)
        for index, item in enumerate(items):
            yield item
            lo, hi = progress_span
            io.progress(lo + (hi - lo) * (index + 1) / total, f"chunk {index + 1} of {total}")

    mdxc_separator.tqdm = reporting_tqdm

    io.progress(0.01, "loading the separation model", force=True)
    t0 = time.perf_counter()
    mdxc_params = {
        "segment_size": int(segment_size) if segment_size else 256,
        "override_model_segment_size": bool(segment_size),
        "batch_size": 1,
        "overlap": overlap,
        "pitch_shift": 0,
    }
    # The library reads the checkpoint straight onto the card and then moves the model
    # there too, so loading briefly needs twice the weights (3.5 GB for the karaoke
    # model). Reading the checkpoint into ordinary memory first halves that.
    original_torch_load = torch.load

    def load_to_cpu(file, *args, **kwargs):  # noqa: ANN001
        kwargs["map_location"] = "cpu"
        return original_torch_load(file, *args, **kwargs)

    torch.load = load_to_cpu
    try:
        separator = Separator(
            log_level=logging.INFO,
            model_file_dir=str(models_dir),
            output_dir=str(output_path.parent),
            normalization_threshold=1.0,
            amplification_threshold=0.0,
            sample_rate=44100,
            use_autocast=False,
            use_native_fp16=False,
            use_torch_compile=False,
            mdxc_params=mdxc_params,
        )
        separator.load_model(model_filename=model)
    except SystemExit as exc:  # audio-separator calls sys.exit(1) on a broken model file
        raise StageFailure(
            "MODEL_DOWNLOAD_FAILED",
            f"The separation model '{model}' could not be loaded. Its file may be incomplete; delete it from the models folder and try again.",
            retryable=True,
        ) from exc
    except Exception as exc:  # noqa: BLE001
        text = f"{type(exc).__name__}: {exc}"
        low = text.lower()
        if "out of memory" in low:
            raise
        if "failed to download" in low or "connection" in low or "max retries" in low or "timed out" in low:
            raise StageFailure(
                "MODEL_DOWNLOAD_FAILED",
                f"The separation model '{model}' could not be downloaded. Check the internet connection and try again.",
                retryable=True,
            ) from exc
        raise
    finally:
        torch.load = original_torch_load
    load_seconds = time.perf_counter() - t0

    # Loading puts the checkpoint and the model on the card at the same time; hand the
    # spare copy back before inference so the cache does not sit on ~2x the weights.
    load_peak_reserved = None
    if device == "cuda":
        import gc

        load_peak_reserved = round(torch.cuda.max_memory_reserved() / 2**20, 1)
        gc.collect()
        torch.cuda.empty_cache()

    instance = separator.model_instance
    precision = getattr(separator, "effective_precision", "fp32")
    if precision != "fp32":
        raise StageFailure("INTERNAL", f"Separation would run in {precision}; only float32 is allowed on this GPU.")
    actual_device = str(getattr(instance, "torch_device", "unknown"))
    if device == "cuda" and not actual_device.startswith("cuda"):
        raise StageFailure(
            "GPU_UNAVAILABLE",
            f"The separation model was placed on '{actual_device}' instead of the graphics card.",
            retryable=False,
        )
    # Keep the stems at their true level: the library would otherwise scale any stem
    # that peaks above the threshold, which breaks "stems add up to the mix".
    instance.normalization_threshold = math.inf

    model_segment = None
    try:
        model_segment = int(instance.model_data_cfgdict.inference.dim_t)
    except Exception:  # noqa: BLE001
        pass

    io.progress(0.08, "reading the audio", force=True)
    audio, sr = sf.read(str(input_path), dtype="float32", always_2d=True)
    if sr != 44100:
        raise StageFailure("INTERNAL", f"Stage input must be 44.1 kHz, got {sr} Hz.")
    if audio.shape[1] == 1:
        audio = np.repeat(audio, 2, axis=1)
    frames = audio.shape[0]

    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()
    t1 = time.perf_counter()
    stems = separator.separate_numpy(audio.copy(), 44100)
    infer_seconds = time.perf_counter() - t1

    names = list(stems.keys())
    pick = next((n for n in names if n.lower() in ("vocals", "vocal", "lead", "lead_vocals")), None)
    if pick is None:
        pick = getattr(instance, "primary_stem_name", None)
    if pick not in stems:
        raise StageFailure("INTERNAL", f"The model returned stems {names}; no vocal stem among them.")
    vocal = np.asarray(stems[pick], dtype=np.float32)
    if vocal.ndim == 1:
        vocal = np.stack([vocal, vocal], axis=1)
    # Sample-align with the input.
    if vocal.shape[0] > frames:
        vocal = vocal[:frames]
    elif vocal.shape[0] < frames:
        vocal = np.concatenate([vocal, np.zeros((frames - vocal.shape[0], vocal.shape[1]), dtype=np.float32)])
    if not np.isfinite(vocal).all():
        raise StageFailure("INTERNAL", "The separation model produced invalid audio.")

    vram_alloc = vram_reserved = None
    if device == "cuda":
        vram_alloc = round(torch.cuda.max_memory_allocated() / 2**20, 1)
        vram_reserved = round(torch.cuda.max_memory_reserved() / 2**20, 1)

    io.progress(0.97, "writing the stem", force=True)
    tmp = output_path.with_name(output_path.name + ".tmp")
    sf.write(str(tmp), vocal, 44100, format="WAV", subtype="FLOAT")
    os.replace(tmp, output_path)

    rms = float(np.sqrt(np.mean(np.square(vocal, dtype=np.float64))))
    in_rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    return {
        "model": model,
        "stem": pick,
        "stems": names,
        "device": actual_device,
        "segmentSize": int(segment_size) if segment_size else model_segment,
        "modelSegmentSize": model_segment,
        "overlap": overlap,
        "precision": precision,
        "frames": frames,
        "audioSeconds": round(frames / 44100, 3),
        "loadSeconds": round(load_seconds, 2),
        "inferSeconds": round(infer_seconds, 2),
        "torchLoadPeakReservedMb": load_peak_reserved,
        "torchPeakAllocatedMb": vram_alloc,
        "torchPeakReservedMb": vram_reserved,
        "rmsDb": round(20 * math.log10(max(rms, 1e-9)), 2),
        "inputRmsDb": round(20 * math.log10(max(in_rms, 1e-9)), 2),
    }


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
