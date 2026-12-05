"""Model choices and the out-of-memory fallback ladders for the GTX 1060 6GB.

Numbers in ``need_mb`` come from measurements on this card (handoffs/A-A0.json and
A-A2.json): the stage process's own peak use plus a margin. They are compared with the
free VRAM reported by nvidia-smi before a GPU stage starts.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

# --------------------------------------------------------------------------- models

VOCAL_MODEL = os.environ.get("KARAOKE_SEPARATE_MODEL") or "bs_roformer_vocals_resurrection_unwa.ckpt"
KARAOKE_MODEL = os.environ.get("KARAOKE_SPLIT_MODEL") or "mel_band_roformer_karaoke_becruily.ckpt"
# Half the size of the first choice; used when even the smallest segment does not fit.
KARAOKE_SMALLER_MODEL = "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt"

WHISPER_MODEL = os.environ.get("KARAOKE_WHISPER_MODEL") or "large-v3"
WHISPER_SMALLER_MODEL = "medium"
WHISPER_CPU_MODEL = "small"
WHISPER_COMPUTE_TYPE = "int8"  # float16 is unusable on Pascal cards; float32 large does not fit

# Alternatives kept for quality comparisons on real songs (not part of the automatic ladder).
VOCAL_MODEL_ALTERNATIVES = ("melband_roformer_big_beta6x.ckpt", "model_bs_roformer_ep_317_sdr_12.9755.ckpt")
KARAOKE_MODEL_ALTERNATIVES = ("mel_band_roformer_karaoke_gabox_v2.ckpt", KARAOKE_SMALLER_MODEL)

MDXC_OVERLAP = 2  # the library default makes 4-6x more passes

# A vocal stem quieter than this (dBFS RMS) is treated as "no vocals in this song".
NO_VOCALS_RMS_DB = -57.0

# Free space wanted on the track's drive before a run starts.
MIN_FREE_DISK_MB = 1500
# Free space wanted in the model folder before a stage that still has to download its model.
MIN_FREE_MODEL_DISK_MB = 5000

# --------------------------------------------------------------------------- ladders

VRAM_FALLBACK = "VRAM_FALLBACK"
MODEL_FALLBACK = "MODEL_FALLBACK"
CPU_FALLBACK = "CPU_FALLBACK"


@dataclass(frozen=True)
class Step:
    """One rung of a fallback ladder."""

    label: str
    settings: dict[str, Any]
    need_mb: int  # free VRAM wanted before trying this rung; 0 for CPU rungs
    warning: str | None = None  # warning code emitted when a run steps down to this rung
    message: str | None = None  # plain-language text of that warning
    models: tuple[str, ...] = field(default_factory=tuple)  # model-manifest keys this rung needs

    @property
    def on_gpu(self) -> bool:
        return self.settings.get("device", "cuda") != "cpu"


def _apply_cpu_policy(steps: list[Step]) -> list[Step]:
    """``KARAOKE_CPU_FALLBACK=off`` removes the (very slow) processor rungs from every ladder."""
    if (os.environ.get("KARAOKE_CPU_FALLBACK") or "on").strip().lower() in ("off", "0", "no", "false", "none"):
        return [step for step in steps if step.on_gpu]
    return steps


def separate_ladder() -> list[Step]:
    model = VOCAL_MODEL
    key = (f"audio-separator/{model}",)
    steps = [
        Step("own segment size", {"model": model, "segmentSize": None, "device": "cuda"}, 2900, models=key),
        Step(
            "segment size 512",
            {"model": model, "segmentSize": 512, "device": "cuda"},
            1400,
            VRAM_FALLBACK,
            "The graphics card ran out of memory while separating the vocals. Trying again in smaller pieces (segment size 512).",
            key,
        ),
        Step(
            "segment size 256",
            {"model": model, "segmentSize": 256, "device": "cuda"},
            1000,
            VRAM_FALLBACK,
            "The graphics card ran out of memory again while separating the vocals. Trying the smallest pieces (segment size 256).",
            key,
        ),
        # The first-choice vocal model is already the smallest of the candidates (205 MB),
        # so there is no "smaller model" rung here: the next step down is the processor.
        Step(
            "processor (CPU)",
            {"model": model, "segmentSize": 256, "device": "cpu"},
            0,
            CPU_FALLBACK,
            "The graphics card could not separate the vocals, so the processor is doing it instead. This is much slower (roughly six minutes for every minute of song).",
            key,
        ),
    ]
    return _apply_cpu_policy(steps)


def split_ladder() -> list[Step]:
    model = KARAOKE_MODEL
    key = (f"audio-separator/{model}",)
    small_key = (f"audio-separator/{KARAOKE_SMALLER_MODEL}",)
    steps = [
        Step("own segment size", {"model": model, "segmentSize": None, "device": "cuda"}, 4100, models=key),
        Step(
            "segment size 512",
            {"model": model, "segmentSize": 512, "device": "cuda"},
            3150,
            VRAM_FALLBACK,
            "The graphics card ran out of memory while splitting lead and backing vocals. Trying again in smaller pieces (segment size 512).",
            key,
        ),
        Step(
            "segment size 256",
            {"model": model, "segmentSize": 256, "device": "cuda"},
            2700,
            VRAM_FALLBACK,
            "The graphics card ran out of memory again while splitting lead and backing vocals. Trying the smallest pieces (segment size 256).",
            key,
        ),
        Step(
            "smaller model",
            {"model": KARAOKE_SMALLER_MODEL, "segmentSize": 256, "device": "cuda"},
            1800,
            MODEL_FALLBACK,
            "The usual lead/backing model does not fit in the graphics card's memory right now. Using a smaller model; the split may be a little less clean.",
            small_key,
        ),
        # On the processor the smaller model is used: measured at about 10 minutes per minute
        # of song on the i5-8400 (the first-choice model is twice as heavy again).
        Step(
            "processor (CPU), smaller model",
            {"model": KARAOKE_SMALLER_MODEL, "segmentSize": 256, "device": "cpu"},
            0,
            CPU_FALLBACK,
            "The graphics card could not split lead and backing vocals, so the processor is doing it instead. This is much slower (roughly ten minutes for every minute of song).",
            small_key,
        ),
    ]
    return _apply_cpu_policy(steps)


def lyrics_ladder() -> list[Step]:
    def whisper_key(name: str) -> tuple[str, ...]:
        return (f"whisper/{name}",)

    steps = [
        # Pinned plan was batch 4; measured at 5.5-5.6 GB for the whole card, over budget.
        Step(
            f"{WHISPER_MODEL}, batch 2",
            {"whisperModel": WHISPER_MODEL, "batchSize": 2, "device": "cuda", "computeType": WHISPER_COMPUTE_TYPE},
            4000,
            models=whisper_key(WHISPER_MODEL),
        ),
        Step(
            f"{WHISPER_MODEL}, batch 1",
            {"whisperModel": WHISPER_MODEL, "batchSize": 1, "device": "cuda", "computeType": WHISPER_COMPUTE_TYPE},
            3250,
            VRAM_FALLBACK,
            "The graphics card ran out of memory while listening to the lyrics. Trying again one piece at a time.",
            whisper_key(WHISPER_MODEL),
        ),
        Step(
            f"{WHISPER_SMALLER_MODEL}, batch 1",
            {"whisperModel": WHISPER_SMALLER_MODEL, "batchSize": 1, "device": "cuda", "computeType": WHISPER_COMPUTE_TYPE},
            2200,
            MODEL_FALLBACK,
            "The usual speech model does not fit in the graphics card's memory right now. Using a smaller one; the lyrics may contain more mistakes.",
            whisper_key(WHISPER_SMALLER_MODEL),
        ),
        Step(
            f"{WHISPER_CPU_MODEL} on the processor",
            {"whisperModel": WHISPER_CPU_MODEL, "batchSize": 1, "device": "cpu", "computeType": "int8"},
            0,
            CPU_FALLBACK,
            "The graphics card could not be used for the lyrics, so the processor is doing it with a small speech model. This is slower and less accurate.",
            whisper_key(WHISPER_CPU_MODEL),
        ),
    ]
    return _apply_cpu_policy(steps)


def vram_wait_seconds() -> float:
    try:
        return max(0.0, float(os.environ.get("KARAOKE_VRAM_WAIT_SEC", "20")))
    except ValueError:
        return 20.0
