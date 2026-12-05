"""Stage ``pitch``: pitch contour of the lead vocal with SwiftF0, on the CPU.

Writes ``PitchData`` JSON: ``{"hopMs": 16.0, "f0": [...]}`` where ``f0[i]`` is the
fundamental frequency in Hz at ``i * 16 ms`` from the start of the stems and 0 means
unvoiced.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main

HOP_MS = 16.0
VOICED_CONFIDENCE = 0.5
# Singing range: C2 to about C6. Narrower than the model's full range to avoid octave slips.
FMIN_HZ = 65.0
FMAX_HZ = 1100.0
# Frames quieter than this are bleed, not singing.
MIN_LOUDNESS_DB = -50.0


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    # Never touch the GPU from this stage.
    os.environ["CUDA_VISIBLE_DEVICES"] = "-1"

    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly
    from swift_f0 import SwiftF0

    input_path = Path(params["input"])
    output_path = Path(params["output"])

    io.progress(0.05, "reading the lead vocal", force=True)
    audio, sr = sf.read(str(input_path), dtype="float32", always_2d=True)
    if audio.shape[0] == 0:
        raise StageFailure("INTERNAL", "The lead vocal file is empty.")
    mono = audio.mean(axis=1)
    duration = len(mono) / float(sr)
    if sr != 16000:
        from math import gcd

        g = gcd(16000, int(sr))
        mono = resample_poly(mono, 16000 // g, int(sr) // g).astype(np.float32)

    io.progress(0.25, "finding the melody", force=True)
    detector = SwiftF0(threads=max(1, min(4, (os.cpu_count() or 2) - 1)), spin=False)
    result = detector.detect(mono, 16000, fmin=FMIN_HZ, fmax=FMAX_HZ)

    pitch = np.asarray(result.pitch_hz, dtype=np.float64)
    voiced = (np.asarray(result.confidence) >= VOICED_CONFIDENCE) & (np.asarray(result.loudness_db) >= MIN_LOUDNESS_DB)
    voiced &= np.isfinite(pitch) & (pitch > 0)
    f0 = np.where(voiced, pitch, 0.0)

    # Drop isolated single voiced frames (16 ms blips are detector noise, not notes).
    if len(f0) >= 3:
        lonely = voiced.copy()
        lonely[1:-1] = voiced[1:-1] & ~voiced[:-2] & ~voiced[2:]
        lonely[0] = lonely[-1] = False
        f0[lonely] = 0.0

    # Never longer than the audio (the track validator allows 1 s of slack).
    max_frames = int(duration * 1000.0 / HOP_MS) + 1
    f0 = f0[:max_frames]

    io.progress(0.9, "writing the melody", force=True)
    data = {"hopMs": HOP_MS, "f0": [round(float(v), 1) for v in f0]}
    tmp = output_path.with_name(output_path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(data, handle, separators=(",", ":"))
    os.replace(tmp, output_path)

    voiced_count = int(np.count_nonzero(f0))
    return {
        "model": "swift-f0 0.3.0",
        "hopMs": HOP_MS,
        "frames": int(len(f0)),
        "voicedFrames": voiced_count,
        "voicedFraction": round(voiced_count / max(1, len(f0)), 4),
        "medianHz": round(float(np.median(f0[f0 > 0])), 1) if voiced_count else None,
    }


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
