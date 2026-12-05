"""Stage ``finalize``: FLAC stems, loudness, reconstruction check and ``track.json``.

Full mode builds the whole track directory from ``work/``:

* ``stems/instrumental.flac``, ``stems/lead.flac`` and (when the vocals were split)
  ``stems/backing.flac``: 44.1 kHz, stereo, 16-bit, identical length. They are built in
  integer arithmetic as ``instrumental = mix - lead - backing``, so the three stems add
  up to the original mix sample for sample (where the instrumental would clip, the part
  that does not fit stays in the vocal stems, so the sum is still exact).
* ``pitch.json`` and ``thumbnail.jpg`` when available.
* ``track.json``, validated with the contracts' ``validate_track(check_audio=True)`` and
  written last, atomically. A stale ``track.json`` is removed before the stems are
  touched, so the manifest only ever describes complete files.

Re-align mode touches nothing but the lyrics inside an existing ``track.json``.
"""
from __future__ import annotations

import math
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from karaoke_stagekit.lyrics_text import check_lines, repair_lines
from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main

SAMPLE_RATE = 44100
BLOCK_FRAMES = 1 << 19  # about 12 s per block
RECONSTRUCTION_LIMIT_DB = -40.0
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _atomic_write_text(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def _peak_db(peak: int) -> float:
    return round(20.0 * math.log10(peak / 32768.0), 2) if peak > 0 else -120.0


def measure_loudness(path: Path) -> float | None:
    """Integrated loudness (LUFS, EBU R 128) of a file, using ffmpeg's ebur128 filter."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    try:
        out = subprocess.run(
            [ffmpeg, "-nostdin", "-hide_banner", "-i", str(path), "-map", "0:a:0", "-af", "ebur128=framelog=quiet", "-f", "null", "-"],
            capture_output=True,
            timeout=600,
            creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    text = out.stderr.decode("utf-8", errors="replace")
    summary = text.rsplit("Summary:", 1)[-1] if "Summary:" in text else text
    match = re.search(r"\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS", summary)
    if not match:
        return None
    value = float(match.group(1))
    # ffmpeg reports -70 LUFS for silence (below its gate): not a meaningful loudness.
    return value if value > -69.9 else None


def write_stems(work: Path, stems_dir: Path, has_backing: bool, io: StageIO) -> dict[str, Any]:
    """Build the FLAC stems block by block; returns frames, peaks and the reconstruction residual."""
    import numpy as np
    import soundfile as sf

    source_path = work / "source.wav"
    vocals_path = work / "vocals.wav"
    lead_path = work / "lead.wav"
    for needed in [source_path, vocals_path] + ([lead_path] if has_backing else []):
        if not needed.is_file():
            raise StageFailure("INTERNAL", f"An intermediate file is missing ({needed.name}); the song has to be processed again from the start.")

    stems_dir.mkdir(parents=True, exist_ok=True)
    names = ["instrumental", "lead"] + (["backing"] if has_backing else [])
    tmp_paths = {name: stems_dir / f"{name}.flac.tmp" for name in names}
    peaks = {name: 0 for name in names}
    residual_energy = 0.0
    mix_energy = 0.0
    clipped = 0

    def quantize(block: Any) -> Any:
        return np.clip(np.rint(block.astype(np.float64) * 32768.0), -32768, 32767).astype(np.int32)

    def fit(block: Any, frames: int) -> Any:
        if block.shape[0] >= frames:
            return block[:frames]
        return np.concatenate([block, np.zeros((frames - block.shape[0], block.shape[1]), dtype=block.dtype)])

    with sf.SoundFile(str(source_path)) as source:
        if source.samplerate != SAMPLE_RATE or source.channels != 2:
            raise StageFailure("INTERNAL", "The converted source audio is not 44.1 kHz stereo.")
        total = source.frames
        if total <= 0:
            raise StageFailure("INTERNAL", "The converted source audio is empty.")
        vocals = sf.SoundFile(str(vocals_path))
        lead = sf.SoundFile(str(lead_path)) if has_backing else None
        writers = {name: sf.SoundFile(str(path), "w", samplerate=SAMPLE_RATE, channels=2, format="FLAC", subtype="PCM_16") for name, path in tmp_paths.items()}
        try:
            if abs(vocals.frames - total) > SAMPLE_RATE // 10:
                raise StageFailure("INTERNAL", "The vocal stem is not the same length as the song; the song has to be processed again.")
            done = 0
            while done < total:
                frames = min(BLOCK_FRAMES, total - done)
                mix = source.read(frames, dtype="int16", always_2d=True).astype(np.int32)
                frames = mix.shape[0]
                if frames == 0:
                    break
                vocal_i = quantize(fit(vocals.read(frames, dtype="float32", always_2d=True), frames))
                if lead is not None:
                    lead_i = quantize(fit(lead.read(frames, dtype="float32", always_2d=True), frames))
                    backing_raw = vocal_i - lead_i
                    backing_i = np.clip(backing_raw, -32768, 32767)
                else:
                    lead_i = vocal_i
                    backing_i = None
                inst_raw = mix - lead_i - (backing_i if backing_i is not None else 0)
                inst_i = np.clip(inst_raw, -32768, 32767)
                excess = inst_raw - inst_i
                if np.any(excess):
                    # The instrumental would clip. Keep "stems add up to the mix" exact by
                    # leaving what does not fit in the lead (then the backing) stem; with the
                    # mix itself in range this always fits.
                    clipped += int(np.count_nonzero(excess))
                    moved = np.clip(lead_i + excess, -32768, 32767)
                    rest = excess - (moved - lead_i)
                    lead_i = moved
                    if backing_i is not None:
                        backing_i = np.clip(backing_i + rest, -32768, 32767)

                out = {"instrumental": inst_i, "lead": lead_i}
                if backing_i is not None:
                    out["backing"] = backing_i
                total_stems = np.zeros_like(mix)
                for name, block in out.items():
                    peaks[name] = max(peaks[name], int(np.abs(block).max(initial=0)))
                    writers[name].write(block.astype(np.int16))
                    total_stems += block
                diff = (mix - total_stems).astype(np.float64)
                residual_energy += float(np.sum(diff * diff))
                mix_f = mix.astype(np.float64)
                mix_energy += float(np.sum(mix_f * mix_f))
                done += frames
                io.progress(0.05 + 0.65 * done / total, "writing the stems")
        finally:
            for writer in writers.values():
                writer.close()
            vocals.close()
            if lead is not None:
                lead.close()

    for name, tmp in tmp_paths.items():
        os.replace(tmp, stems_dir / f"{name}.flac")
    if not has_backing:
        stale = stems_dir / "backing.flac"
        if stale.exists():
            stale.unlink()

    if mix_energy <= 0:
        residual_db = -120.0
    elif residual_energy <= 0:
        residual_db = -120.0
    else:
        residual_db = max(-120.0, 10.0 * math.log10(residual_energy / mix_energy))
    return {"frames": done, "peaks": peaks, "residualDb": round(residual_db, 2), "clippedSamples": clipped, "names": names}


def _load_lyrics(work: Path, duration: float) -> dict[str, Any]:
    import json

    path = work / "lyrics.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    lines = repair_lines(data.get("lines") or [], duration)
    problems = check_lines(lines, duration)
    if problems:  # cannot happen after repair_lines; never write a manifest that breaks the contract
        print(f"lyrics dropped, repair left problems: {problems[:5]}", file=sys.stderr)
        lines = []
    status = str(data.get("status") or "none")
    source = str(data.get("source") or "none")
    if not lines or status == "none" or source == "none":
        status, source, lines = "none", "none", []
    return {"status": status, "source": source, "lines": lines, "language": data.get("language")}


def finalize_full(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    from karaoke_contracts import Audio, Lyrics, PipelineInfo, PitchRef, Stem, Stems, Track, TrackSource
    from karaoke_contracts.validate import validate_track

    started = time.monotonic()
    track_dir = Path(params["trackDir"])
    work = Path(params["workDir"])
    manifest = track_dir / "track.json"
    has_backing = bool(params.get("hasBacking"))
    has_pitch = bool(params.get("hasPitch")) and (work / "pitch.json").is_file()

    # The old manifest (if any) describes files that are about to change. Remember what
    # must carry over from it: when the track was first made, the user's lyric offset,
    # and the lyrics revision (which only ever goes up).
    previous = None
    if manifest.exists():
        try:
            candidate = Track.model_validate_json(manifest.read_text(encoding="utf-8"))
            previous = candidate if candidate.id == params["trackId"] else None
        except Exception:  # noqa: BLE001 - unreadable or from an older schema: start afresh
            previous = None
        manifest.unlink()

    io.progress(0.02, "writing the stems", force=True)
    stems = write_stems(work, track_dir / "stems", has_backing, io)
    duration = stems["frames"] / SAMPLE_RATE
    if stems["residualDb"] > RECONSTRUCTION_LIMIT_DB:
        raise StageFailure("INTERNAL", f"The stems do not add up to the original song (residual {stems['residualDb']} dB).")

    io.progress(0.72, "measuring loudness", force=True)
    loudness = measure_loudness(work / "source.wav")

    outputs = [f"stems/{name}.flac" for name in stems["names"]]
    pitch_ref = None
    pitch_target = track_dir / "pitch.json"
    if has_pitch:
        import json

        pitch_data = json.loads((work / "pitch.json").read_text(encoding="utf-8"))
        tmp = track_dir / "pitch.json.tmp"
        shutil.copyfile(work / "pitch.json", tmp)
        os.replace(tmp, pitch_target)
        pitch_ref = PitchRef(path="pitch.json", hop_ms=float(pitch_data["hopMs"]))
        outputs.append("pitch.json")
    elif pitch_target.exists():
        pitch_target.unlink()

    thumbnail = None
    thumb_target = track_dir / "thumbnail.jpg"
    if params.get("thumbnail") and (work / str(params["thumbnail"])).is_file():
        tmp = track_dir / "thumbnail.jpg.tmp"
        shutil.copyfile(work / str(params["thumbnail"]), tmp)
        os.replace(tmp, thumb_target)
        thumbnail = "thumbnail.jpg"
        outputs.append("thumbnail.jpg")
    elif thumb_target.exists():
        thumb_target.unlink()

    io.progress(0.85, "writing the track file", force=True)
    lyrics = _load_lyrics(work, duration)
    source = params.get("source") or {}
    peaks = stems["peaks"]
    stage_sec = {str(k): round(float(v), 3) for k, v in (params.get("stageSec") or {}).items()}
    stage_sec["finalize"] = round(time.monotonic() - started, 3)
    warnings = [str(w) for w in params.get("warnings") or []]
    if stems["clippedSamples"]:
        print(f"note: {stems['clippedSamples']} instrumental samples did not fit in 16 bits; the excess was kept in the vocal stems", file=sys.stderr)

    new_lyrics = Lyrics(status=lyrics["status"], source=lyrics["source"], revision=0, offset_ms=0, lines=lyrics["lines"])
    created_at = datetime.now(timezone.utc).replace(microsecond=0)
    if previous is not None:
        created_at = previous.created_at
        new_lyrics.offset_ms = previous.lyrics.offset_ms
        unchanged = (
            previous.lyrics.status == new_lyrics.status
            and previous.lyrics.source == new_lyrics.source
            and [line.model_dump() for line in previous.lyrics.lines] == [line.model_dump() for line in new_lyrics.lines]
        )
        new_lyrics.revision = previous.lyrics.revision if unchanged else previous.lyrics.revision + 1

    track = Track(
        id=params["trackId"],
        title=str(params.get("title") or "Untitled"),
        artist=params.get("artist") or None,
        duration_sec=round(duration, 6),
        language=params.get("language") or lyrics.get("language") or None,
        created_at=created_at,
        thumbnail=thumbnail,
        source=TrackSource(kind=source.get("kind", "upload"), url=source.get("url"), video_id=source.get("videoId"), filename=source.get("filename")),
        audio=Audio(
            loudness_lufs=loudness,
            stems=Stems(
                instrumental=Stem(path="stems/instrumental.flac", peak_db=_peak_db(peaks["instrumental"])),
                lead=Stem(path="stems/lead.flac", peak_db=_peak_db(peaks["lead"])),
                backing=Stem(path="stems/backing.flac", peak_db=_peak_db(peaks["backing"])) if has_backing else None,
            ),
        ),
        lyrics=new_lyrics,
        pitch=pitch_ref,
        pipeline=PipelineInfo(models={str(k): str(v) for k, v in (params.get("models") or {}).items()}, stage_sec=stage_sec, warnings=warnings),
    )

    problems = validate_track(track, track_dir=track_dir, check_audio=True)
    if problems:
        for problem in problems:
            print(f"validate_track: {problem}", file=sys.stderr)
        raise StageFailure("INTERNAL", "The finished track did not pass its final check: " + "; ".join(problems[:3]))

    _atomic_write_text(manifest, track.to_json_str(indent=2) + "\n")
    io.progress(1.0, None, force=True)
    return {
        "outputs": outputs,
        "durationSec": round(duration, 6),
        "residualDb": stems["residualDb"],
        "clippedSamples": stems["clippedSamples"],
        "loudnessLufs": loudness,
        "lyricsStatus": lyrics["status"],
        "lines": len(lyrics["lines"]),
        "revision": new_lyrics.revision,
    }


def finalize_realign(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    from karaoke_contracts import Lyrics, Track
    from karaoke_contracts.validate import validate_track

    track_dir = Path(params["trackDir"])
    work = Path(params["workDir"])
    manifest = track_dir / "track.json"
    try:
        track = Track.model_validate_json(manifest.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        raise StageFailure("INTERNAL", "This track's file could not be read, so its lyrics cannot be re-timed. Process the song again.") from exc

    io.progress(0.2, "updating the lyrics", force=True)
    lyrics = _load_lyrics(work, track.duration_sec)
    if lyrics["status"] == "none":
        raise StageFailure("ALIGNMENT_FAILED", "The new lyrics could not be timed to the song. The track still has its previous lyrics.")

    old_revision = track.lyrics.revision
    track.lyrics = Lyrics(
        status=lyrics["status"],
        source=lyrics["source"],
        revision=old_revision + 1,
        offset_ms=track.lyrics.offset_ms,
        lines=lyrics["lines"],
    )
    language = params.get("language") or lyrics.get("language")
    if language:
        track.language = language

    # Refresh only the lyric-related bookkeeping.
    lyric_codes = tuple(str(c) for c in params.get("lyricsWarningCodes") or [])
    kept = [w for w in track.pipeline.warnings if w.split(":", 1)[0].strip() not in lyric_codes]
    for warning in params.get("lyricsWarnings") or []:
        if warning not in kept:
            kept.append(str(warning))
    track.pipeline.warnings = kept
    for key in [k for k in track.pipeline.models if k == "lyrics" or k.startswith("lyrics.")]:
        del track.pipeline.models[key]
    for key, value in (params.get("models") or {}).items():
        if key == "lyrics" or str(key).startswith("lyrics."):
            track.pipeline.models[str(key)] = str(value)
    if "lyrics" in (params.get("stageSec") or {}):
        track.pipeline.stage_sec["lyrics"] = round(float(params["stageSec"]["lyrics"]), 3)

    problems = validate_track(track, track_dir=track_dir, check_audio=True)
    if problems:
        for problem in problems:
            print(f"validate_track: {problem}", file=sys.stderr)
        raise StageFailure("INTERNAL", "The re-timed lyrics did not pass the final check: " + "; ".join(problems[:3]))

    _atomic_write_text(manifest, track.to_json_str(indent=2) + "\n")
    io.progress(1.0, None, force=True)
    return {"outputs": [], "lyricsStatus": lyrics["status"], "lines": len(lyrics["lines"]), "revision": old_revision + 1}


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    if params.get("mode") == "realign":
        return finalize_realign(params, io)
    return finalize_full(params, io)


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))
