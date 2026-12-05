"""Build the synthetic speech test clip (no downloaded material).

Windows text-to-speech (System.Speech, via PowerShell) reads a few lines written for this
project; each line is placed at a known time over the contracts fixture instrumental.

    uv run --project pipeline python pipeline/tests/assets/make_speech_clip.py

Outputs (next to this file):
    speech_mix.flac      44.1 kHz stereo, speech + instrumental (the pipeline input)
    speech_only.flac     the speech alone (same length)
    speech_lines.json    [{ "text", "start", "end" }] - line times are exact
    speech_lyrics.txt    the lines as pasted lyrics
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from karaoke_contracts.paths import FIXTURES_DIR

HERE = Path(__file__).resolve().parent
SR = 44100

LINES = [
    (2.0, "The morning sun is rising over the hills"),
    (6.5, "We walk along the river to the sea"),
    (11.0, "Every little bird begins to sing"),
    (15.5, "The wind is calling out your name today"),
    (20.0, "Hold my hand and never let me go"),
    (24.5, "Tonight we dance beneath the silver moon"),
]

PS_SCRIPT = r"""
param([string]$Text, [string]$Out, [string]$Voice)
Add-Type -AssemblyName System.Speech
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(44100, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $s.SelectVoice($Voice) } catch { }
$s.Rate = -2
$s.SetOutputToWaveFile($Out, $fmt)
$s.Speak($Text)
$s.Dispose()
"""


def synth(text: str, out: Path, voice: str, script: Path) -> np.ndarray:
    subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), "-Text", text, "-Out", str(out), "-Voice", voice],
        check=True,
    )
    data, sr = sf.read(str(out), dtype="float32", always_2d=True)
    assert sr == SR, sr
    mono = data[:, 0]
    # Trim leading/trailing digital silence so the placed start time is the true onset.
    loud = np.flatnonzero(np.abs(mono) > 1e-3)
    return mono[loud[0] : loud[-1] + 1] if loud.size else mono


def main() -> int:
    voice = sys.argv[1] if len(sys.argv) > 1 else "Microsoft David Desktop"
    instrumental, sr = sf.read(
        str(FIXTURES_DIR / "tracks" / "trk_demo00000001" / "stems" / "instrumental.flac"), dtype="float32", always_2d=True
    )
    assert sr == SR
    total = len(instrumental)
    speech = np.zeros(total, dtype=np.float32)
    meta = []
    with tempfile.TemporaryDirectory() as tmp:
        script = Path(tmp) / "tts.ps1"
        script.write_text(PS_SCRIPT, encoding="utf-8")
        for index, (start, text) in enumerate(LINES):
            clip = synth(text, Path(tmp) / f"line{index}.wav", voice, script)
            clip = clip / max(float(np.abs(clip).max()), 1e-6) * 0.6
            a = int(round(start * SR))
            b = min(total, a + len(clip))
            speech[a:b] += clip[: b - a]
            meta.append({"text": text, "start": round(a / SR, 3), "end": round(b / SR, 3)})

    speech_st = np.stack([speech, speech], axis=1)
    mix = instrumental * 0.5 + speech_st
    peak = float(np.abs(mix).max())
    if peak > 0.98:
        mix *= 0.98 / peak
        speech_st *= 0.98 / peak
    sf.write(str(HERE / "speech_mix.flac"), mix, SR, format="FLAC", subtype="PCM_16")
    sf.write(str(HERE / "speech_only.flac"), speech_st, SR, format="FLAC", subtype="PCM_16")
    (HERE / "speech_lines.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8", newline="\n")
    (HERE / "speech_lyrics.txt").write_text("\n".join(t for _, t in LINES) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({"voice": voice, "seconds": total / SR, "lines": meta}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
