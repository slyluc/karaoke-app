"""Track validation: the schema plus the rules a JSON Schema cannot express.

    problems = validate_track(doc, track_dir=path, check_audio=True)
    if problems: ...

Command line:  python -m karaoke_contracts.validate <track directory> [--audio]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path, PurePosixPath
from typing import Any

from pydantic import ValidationError

from .models import LyricsSource, LyricsStatus, PitchData, Track

TIME_TOLERANCE = 1e-3  # seconds
DURATION_TOLERANCE = 0.05  # seconds
RECONSTRUCTION_TOLERANCE_DB = -40.0


def validate_track(
    doc: Track | dict[str, Any],
    *,
    track_dir: Path | None = None,
    check_audio: bool = False,
) -> list[str]:
    """Return a list of problems; an empty list means the track is valid.

    ``track_dir`` enables file-existence checks. ``check_audio`` additionally opens the
    stems (needs the ``tools`` extra: numpy + soundfile) and checks format, equal length
    and duration.
    """
    if isinstance(doc, Track):
        track = doc
    else:
        try:
            track = Track.model_validate(doc)
        except ValidationError as exc:
            return [f"schema: {'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in exc.errors()]

    problems: list[str] = []
    problems += _check_lyrics(track)
    problems += _check_paths(track)
    if track_dir is not None:
        problems += _check_files(track, track_dir)
        if check_audio and not problems:
            problems += _check_audio(track, track_dir)
    return problems


def _check_lyrics(track: Track) -> list[str]:
    out: list[str] = []
    lyrics = track.lyrics
    if (lyrics.status is LyricsStatus.NONE) != (lyrics.source is LyricsSource.NONE):
        out.append("lyrics: status and source must both be 'none' or neither")
    if lyrics.status is LyricsStatus.NONE and lyrics.lines:
        out.append("lyrics: status is 'none' but lines are present")
    if lyrics.status is not LyricsStatus.NONE and not lyrics.lines:
        out.append("lyrics: status is not 'none' but there are no lines")

    seen_ids: set[str] = set()
    previous_line_end = 0.0
    for li, line in enumerate(lyrics.lines):
        where = f"lyrics.lines[{li}]"
        if line.id in seen_ids:
            out.append(f"{where}: duplicate id {line.id!r}")
        seen_ids.add(line.id)
        if not line.words:
            out.append(f"{where}: has no words")
            continue
        if abs(line.start - line.words[0].start) > TIME_TOLERANCE:
            out.append(f"{where}: start must equal its first word's start")
        if abs(line.end - line.words[-1].end) > TIME_TOLERANCE:
            out.append(f"{where}: end must equal its last word's end")
        if line.start + TIME_TOLERANCE < previous_line_end:
            out.append(f"{where}: starts before the previous line ends")
        previous_line_end = line.end
        if line.end > track.duration_sec + DURATION_TOLERANCE:
            out.append(f"{where}: ends after the track does")
        previous_word_end = line.start
        for wi, word in enumerate(line.words):
            if word.end < word.start:
                out.append(f"{where}.words[{wi}]: end is before start")
            if word.start + TIME_TOLERANCE < previous_word_end:
                out.append(f"{where}.words[{wi}]: overlaps the previous word")
            previous_word_end = word.end
            if not word.text.strip():
                out.append(f"{where}.words[{wi}]: empty text")
    return out


def _relative_paths(track: Track) -> list[tuple[str, str]]:
    stems = track.audio.stems
    paths = [("audio.stems.instrumental", stems.instrumental.path), ("audio.stems.lead", stems.lead.path)]
    if stems.backing is not None:
        paths.append(("audio.stems.backing", stems.backing.path))
    if track.pitch is not None:
        paths.append(("pitch", track.pitch.path))
    if track.thumbnail is not None:
        paths.append(("thumbnail", track.thumbnail))
    return paths


def _check_paths(track: Track) -> list[str]:
    out: list[str] = []
    for where, path in _relative_paths(track):
        pure = PurePosixPath(path)
        if "\\" in path or pure.is_absolute() or ".." in pure.parts or ":" in path:
            out.append(f"{where}: path must be relative with forward slashes, got {path!r}")
    return out


def _check_files(track: Track, track_dir: Path) -> list[str]:
    out = [f"{where}: file not found: {path}" for where, path in _relative_paths(track) if not (track_dir / path).is_file()]
    if track.pitch is not None and (track_dir / track.pitch.path).is_file():
        try:
            data = PitchData.model_validate_json((track_dir / track.pitch.path).read_text(encoding="utf-8"))
        except ValidationError as exc:
            out.append(f"pitch: file does not match PitchData: {exc.errors()[0]['msg']}")
        else:
            if abs(data.hop_ms - track.pitch.hop_ms) > 1e-6:
                out.append("pitch: hopMs in the file differs from the manifest")
            covered = len(data.f0) * data.hop_ms / 1000
            if covered > track.duration_sec + 1.0:
                out.append("pitch: contour is longer than the track")
    return out


def _check_audio(track: Track, track_dir: Path) -> list[str]:
    try:
        import numpy as np
        import soundfile as sf
    except ImportError:  # pragma: no cover - depends on the optional extra
        return ["audio: numpy and soundfile are required for check_audio (install the 'tools' extra)"]

    out: list[str] = []
    stems = track.audio.stems
    named = [("instrumental", stems.instrumental), ("lead", stems.lead)]
    if stems.backing is not None:
        named.append(("backing", stems.backing))

    frames: dict[str, int] = {}
    for name, stem in named:
        info = sf.info(str(track_dir / stem.path))
        frames[name] = info.frames
        if info.samplerate != track.audio.sample_rate:
            out.append(f"audio.stems.{name}: sample rate {info.samplerate}, expected {track.audio.sample_rate}")
        if info.channels != track.audio.channels:
            out.append(f"audio.stems.{name}: {info.channels} channels, expected {track.audio.channels}")
        if info.format != "FLAC":
            out.append(f"audio.stems.{name}: container is {info.format}, expected FLAC")
    if len(set(frames.values())) > 1:
        out.append(f"audio.stems: lengths differ: {frames}")
    else:
        seconds = next(iter(frames.values())) / track.audio.sample_rate
        if abs(seconds - track.duration_sec) > DURATION_TOLERANCE:
            out.append(f"durationSec is {track.duration_sec} but the stems are {seconds:.3f} s long")

    # Optional reconstruction check: when the pipeline kept the original mix next to the stems.
    mix_path = track_dir / "work" / "source.wav"
    if not out and mix_path.is_file():
        mix, _ = sf.read(str(mix_path), dtype="float32", always_2d=True)
        total = np.zeros_like(mix)
        for _, stem in named:
            data, _ = sf.read(str(track_dir / stem.path), dtype="float32", always_2d=True)
            n = min(len(data), len(total))
            total[:n] += data[:n]
        residual = float(np.sqrt(np.mean((mix - total) ** 2)))
        reference = float(np.sqrt(np.mean(mix**2))) or 1e-9
        ratio_db = 20 * np.log10(max(residual, 1e-9) / reference)
        if ratio_db > RECONSTRUCTION_TOLERANCE_DB:
            out.append(f"audio.stems: do not add up to the original mix (residual {ratio_db:.1f} dB)")
    return out


def load_track(track_dir: Path) -> Track:
    return Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    check_audio = "--audio" in args
    args = [a for a in args if a != "--audio"]
    if len(args) != 1:
        print("usage: python -m karaoke_contracts.validate <track directory> [--audio]", file=sys.stderr)
        return 2
    track_dir = Path(args[0])
    try:
        doc = json.loads((track_dir / "track.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"cannot read track.json: {exc}", file=sys.stderr)
        return 2
    problems = validate_track(doc, track_dir=track_dir, check_audio=check_audio)
    for problem in problems:
        print(problem)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 0 if not problems else 1


if __name__ == "__main__":
    raise SystemExit(main())
