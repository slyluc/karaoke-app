"""Stage ``finalize`` on synthetic intermediates (no GPU)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from karaoke_contracts import Track
from karaoke_contracts.validate import validate_track
from karaoke_pipeline.stageproc import run_child

SR = 44100


def tone(freq: float, seconds: float, amp: float, phase: float = 0.0) -> np.ndarray:
    t = np.arange(int(seconds * SR)) / SR
    mono = amp * np.sin(2 * np.pi * freq * t + phase)
    return np.stack([mono, mono * 0.8], axis=1).astype(np.float32)


def make_work(track_dir: Path, *, seconds: float = 4.0, vocal_amp: float = 0.25, lead: bool = True, lyrics: dict | None = None, pitch: bool = True) -> Path:
    work = track_dir / "work"
    work.mkdir(parents=True, exist_ok=True)
    backing = tone(330, seconds, 0.1)
    lead_f = tone(220, seconds, vocal_amp)
    vocals = lead_f + backing
    mix = tone(110, seconds, 0.3) + tone(55, seconds, 0.2, 1.0) + vocals
    sf.write(str(work / "source.wav"), np.clip(mix, -1, 1), SR, subtype="PCM_16")
    sf.write(str(work / "vocals.wav"), vocals, SR, subtype="FLOAT")
    if lead:
        sf.write(str(work / "lead.wav"), lead_f, SR, subtype="FLOAT")
    if lyrics is None:
        lyrics = {
            "status": "aligned",
            "source": "provided",
            "language": "en",
            "lines": [
                {"text": "Hello there", "words": [{"text": "Hello", "start": 0.5, "end": 0.9, "confidence": 0.9}, {"text": "there", "start": 1.0, "end": 1.4, "confidence": 0.8}]},
                {"text": "Second line", "words": [{"text": "Second", "start": 2.0, "end": 2.4, "confidence": 0.7}, {"text": "line", "start": 2.5, "end": 3.0, "confidence": 0.9}]},
            ],
        }
    (work / "lyrics.json").write_text(json.dumps(lyrics), encoding="utf-8")
    if pitch:
        frames = int(seconds * 1000 / 16)
        (work / "pitch.json").write_text(json.dumps({"hopMs": 16.0, "f0": [220.0] * frames}), encoding="utf-8")
    return work


def params_for(track_dir: Path, **extra: Any) -> dict[str, Any]:
    params = {
        "stage": "finalize",
        "attempt": 1,
        "mode": "full",
        "trackDir": str(track_dir),
        "workDir": str(track_dir / "work"),
        "trackId": "trk_test00000001",
        "title": "Synthetic",
        "artist": "Nobody",
        "language": "en",
        "source": {"kind": "upload", "url": None, "videoId": None, "filename": "synthetic.wav"},
        "thumbnail": None,
        "hasBacking": True,
        "hasPitch": True,
        "warnings": ["VRAM_FALLBACK: The graphics card ran out of memory.", "ALIGNMENT_LOW_CONFIDENCE: check the lyrics"],
        "stageSec": {"ingest": 1.0, "separate": 40.0},
        "models": {"separate": "model-a.ckpt", "lyrics": "whisper large-v3", "lyrics.align": "WAV2VEC2"},
    }
    params.update(extra)
    return params


def finalize(track_dir: Path, **extra: Any):
    return run_child("runner", "karaoke_pipeline.stages.finalize", params_for(track_dir, **extra), models_dir=None, offline=True)


def read_int16(path: Path) -> np.ndarray:
    data, sr = sf.read(str(path), dtype="int16", always_2d=True)
    assert sr == SR
    return data.astype(np.int32)


def test_full_finalize_produces_a_valid_track(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    make_work(track_dir)
    outcome = finalize(track_dir)
    assert outcome.ok, outcome.describe_failure()

    doc = json.loads((track_dir / "track.json").read_text(encoding="utf-8"))
    assert validate_track(doc, track_dir=track_dir, check_audio=True) == []
    track = Track.model_validate(doc)
    assert track.id == "trk_test00000001" and track.title == "Synthetic" and track.artist == "Nobody"
    assert abs(track.duration_sec - 4.0) < 1e-6
    assert track.audio.stems.backing is not None and track.pitch is not None and track.pitch.hop_ms == 16.0
    assert track.lyrics.status == "aligned" and track.lyrics.source == "provided" and track.lyrics.revision == 0
    assert [line.id for line in track.lyrics.lines] == ["l1", "l2"]
    assert track.pipeline.warnings == params_for(track_dir)["warnings"]
    assert track.pipeline.stage_sec["separate"] == 40.0 and "finalize" in track.pipeline.stage_sec
    assert track.audio.loudness_lufs is not None and -40 < track.audio.loudness_lufs < 0
    assert track.audio.stems.lead.peak_db is not None and -13 < track.audio.stems.lead.peak_db < -11  # 0.25 -> -12 dB

    # The stems add up to the mix sample for sample.
    mix = read_int16(track_dir / "work" / "source.wav")
    total = sum(read_int16(track_dir / "stems" / f"{name}.flac") for name in ("instrumental", "lead", "backing"))
    assert total.shape == mix.shape and np.array_equal(total, mix)
    for name in ("instrumental", "lead", "backing"):
        info = sf.info(str(track_dir / "stems" / f"{name}.flac"))
        assert (info.format, info.subtype, info.samplerate, info.channels, info.frames) == ("FLAC", "PCM_16", SR, 2, 4 * SR)
    assert not list(track_dir.rglob("*.tmp"))
    assert outcome.result["residualDb"] == -120.0 and outcome.result["clippedSamples"] == 0


def test_without_backing_or_pitch(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    make_work(track_dir, lead=False, pitch=False)
    (track_dir / "stems").mkdir()
    (track_dir / "stems" / "backing.flac").write_bytes(b"stale")
    (track_dir / "pitch.json").write_text("{}", encoding="utf-8")
    outcome = finalize(track_dir, hasBacking=False, hasPitch=False)
    assert outcome.ok, outcome.describe_failure()
    track = Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))
    assert track.audio.stems.backing is None and track.pitch is None
    assert not (track_dir / "stems" / "backing.flac").exists() and not (track_dir / "pitch.json").exists()
    assert validate_track(track, track_dir=track_dir, check_audio=True) == []
    mix = read_int16(track_dir / "work" / "source.wav")
    total = read_int16(track_dir / "stems" / "instrumental.flac") + read_int16(track_dir / "stems" / "lead.flac")
    assert np.array_equal(total, mix)


def test_stems_that_would_clip_still_add_up_exactly(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    work = make_work(track_dir)
    # A "vocal estimate" that is out of phase with the mix: mix - vocals overshoots 16 bits.
    mix, _ = sf.read(str(work / "source.wav"), dtype="float32", always_2d=True)
    sf.write(str(work / "vocals.wav"), -0.9 * mix, SR, subtype="FLOAT")
    sf.write(str(work / "lead.wav"), -0.5 * mix, SR, subtype="FLOAT")
    for has_backing in (True, False):
        outcome = finalize(track_dir, hasBacking=has_backing)
        assert outcome.ok, outcome.describe_failure()
        assert outcome.result["clippedSamples"] > 0 and outcome.result["residualDb"] == -120.0
        doc = json.loads((track_dir / "track.json").read_text(encoding="utf-8"))
        assert validate_track(doc, track_dir=track_dir, check_audio=True) == []
        names = ("instrumental", "lead", "backing") if has_backing else ("instrumental", "lead")
        total = sum(read_int16(track_dir / "stems" / f"{name}.flac") for name in names)
        assert np.array_equal(total, read_int16(work / "source.wav"))
        assert int(np.abs(read_int16(track_dir / "stems" / "instrumental.flac")).max()) >= 32767


def test_bad_lyric_timings_are_repaired_not_written(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    lyrics = {
        "status": "needs_review",
        "source": "transcribed",
        "language": "da",
        "lines": [
            {"text": "late line", "words": [{"text": "late", "start": 3.9, "end": 9.0, "confidence": 0.2}, {"text": "line", "start": 8.0, "end": 9.5, "confidence": 2.0}]},
            {"text": "early line", "words": [{"text": "early", "start": -1.0, "end": 1.0}, {"text": "line", "start": 0.5, "end": 0.7}]},
        ],
    }
    make_work(track_dir, lyrics=lyrics)
    outcome = finalize(track_dir, language=None)
    assert outcome.ok, outcome.describe_failure()
    track = Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))
    assert validate_track(track, track_dir=track_dir, check_audio=True) == []
    assert track.lyrics.status == "needs_review" and track.language == "da"
    assert [line.text for line in track.lyrics.lines] == ["early line", "late line"]
    assert track.lyrics.lines[-1].end <= 4.0


def test_empty_lyrics_become_status_none(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    make_work(track_dir, lyrics={"status": "aligned", "source": "provided", "lines": []})
    assert finalize(track_dir).ok
    track = Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))
    assert (track.lyrics.status, track.lyrics.source, track.lyrics.lines) == ("none", "none", [])


def test_a_stale_manifest_is_removed_before_anything_else(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    work = make_work(track_dir)
    (track_dir / "track.json").write_text('{"old": true}', encoding="utf-8")
    (work / "vocals.wav").unlink()  # make the stage fail after it has started
    outcome = finalize(track_dir)
    assert not outcome.ok and outcome.fail["code"] == "INTERNAL"
    assert not (track_dir / "track.json").exists()


def test_thumbnail_is_published(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    work = make_work(track_dir)
    (work / "thumbnail.jpg").write_bytes(b"\xff\xd8\xff\xd9")
    assert finalize(track_dir, thumbnail="thumbnail.jpg").ok
    track = Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))
    assert track.thumbnail == "thumbnail.jpg" and (track_dir / "thumbnail.jpg").read_bytes() == b"\xff\xd8\xff\xd9"


# --------------------------------------------------------------------------- re-align


def realign(track_dir: Path, **extra: Any):
    params = {
        "stage": "finalize",
        "attempt": 1,
        "mode": "realign",
        "trackDir": str(track_dir),
        "workDir": str(track_dir / "work"),
        "trackId": "trk_test00000001",
        "language": None,
        "lyricsWarnings": ["LRCLIB_MISS: nothing found online"],
        "lyricsWarningCodes": ["LRCLIB_MISS", "ALIGNMENT_LOW_CONFIDENCE", "ALIGNMENT_FAILED"],
        "stageSec": {"lyrics": 12.5},
        "models": {"lyrics": "whisper medium", "align": "ignored-not-a-lyrics-key"},
    }
    params.update(extra)
    return run_child("runner", "karaoke_pipeline.stages.finalize", params, models_dir=None, offline=True)


def test_realign_changes_only_the_lyrics(tmp_path: Path) -> None:
    import shutil

    track_dir = tmp_path / "trk"
    work = make_work(track_dir)
    assert finalize(track_dir).ok
    manifest = track_dir / "track.json"
    before = json.loads(manifest.read_text(encoding="utf-8"))
    before["lyrics"]["offsetMs"] = -120  # the user's own setting must survive
    before["lyrics"]["revision"] = 4
    manifest.write_text(json.dumps(before), encoding="utf-8")
    stems_before = {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in (track_dir / "stems").iterdir()}

    # The server may have deleted work/ after the first run: only lyrics.json comes back.
    shutil.rmtree(work)
    work.mkdir()
    new_lyrics = {"status": "aligned", "source": "provided", "language": "en", "lines": [{"text": "Brand new", "words": [{"text": "Brand", "start": 1.0, "end": 1.5, "confidence": 0.9}, {"text": "new", "start": 1.6, "end": 2.0, "confidence": 0.9}]}]}
    (work / "lyrics.json").write_text(json.dumps(new_lyrics), encoding="utf-8")

    outcome = realign(track_dir)
    assert outcome.ok, outcome.describe_failure()
    after = json.loads(manifest.read_text(encoding="utf-8"))
    assert validate_track(after, track_dir=track_dir, check_audio=True) == []
    assert after["lyrics"]["revision"] == 5 and after["lyrics"]["offsetMs"] == -120
    assert [line["text"] for line in after["lyrics"]["lines"]] == ["Brand new"]
    for key in ("id", "title", "artist", "durationSec", "createdAt", "thumbnail", "source", "audio", "pitch", "schemaVersion", "language"):
        assert after[key] == before[key], key
    assert after["pipeline"]["warnings"] == ["VRAM_FALLBACK: The graphics card ran out of memory.", "LRCLIB_MISS: nothing found online"]
    assert after["pipeline"]["models"] == {"separate": "model-a.ckpt", "lyrics": "whisper medium"}
    assert after["pipeline"]["stageSec"]["lyrics"] == 12.5 and after["pipeline"]["stageSec"]["separate"] == 40.0
    stems_after = {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in (track_dir / "stems").iterdir()}
    assert stems_after == stems_before


def test_realign_with_nothing_timed_keeps_the_old_lyrics(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    work = make_work(track_dir)
    assert finalize(track_dir).ok
    manifest = track_dir / "track.json"
    before = manifest.read_bytes()
    (work / "lyrics.json").write_text(json.dumps({"status": "none", "source": "none", "lines": []}), encoding="utf-8")
    outcome = realign(track_dir)
    assert not outcome.ok and outcome.fail["code"] == "ALIGNMENT_FAILED"
    assert manifest.read_bytes() == before


def test_rebuilding_a_finished_track_keeps_its_age_offset_and_rising_revision(tmp_path: Path) -> None:
    track_dir = tmp_path / "trk"
    work = make_work(track_dir)
    assert finalize(track_dir).ok
    manifest = track_dir / "track.json"
    first = json.loads(manifest.read_text(encoding="utf-8"))
    assert first["lyrics"]["revision"] == 0

    # The user has set an offset and edited the lyrics twice since.
    first["lyrics"]["offsetMs"] = 80
    first["lyrics"]["revision"] = 2
    first["createdAt"] = "2026-01-02T03:04:05Z"
    manifest.write_text(json.dumps(first), encoding="utf-8")

    # Same pipeline lyrics again (for example only the title changed): nothing about the lyrics moves.
    outcome = finalize(track_dir, title="Renamed")
    assert outcome.ok and outcome.result["revision"] == 2
    again = json.loads(manifest.read_text(encoding="utf-8"))
    assert again["title"] == "Renamed" and again["createdAt"] == "2026-01-02T03:04:05Z"
    assert again["lyrics"]["revision"] == 2 and again["lyrics"]["offsetMs"] == 80

    # Different lyrics from the pipeline: the revision goes up, never back to 0.
    changed = {"status": "aligned", "source": "transcribed", "lines": [{"text": "Other words", "words": [{"text": "Other", "start": 1.0, "end": 1.4, "confidence": 0.9}, {"text": "words", "start": 1.5, "end": 2.0, "confidence": 0.9}]}]}
    (work / "lyrics.json").write_text(json.dumps(changed), encoding="utf-8")
    outcome = finalize(track_dir, title="Renamed")
    assert outcome.ok and outcome.result["revision"] == 3
    third = json.loads(manifest.read_text(encoding="utf-8"))
    assert third["lyrics"]["revision"] == 3 and third["lyrics"]["offsetMs"] == 80 and third["createdAt"] == "2026-01-02T03:04:05Z"
    assert validate_track(third, track_dir=track_dir, check_audio=True) == []

    # A manifest that belongs to another track (or cannot be read) is not carried over.
    third["id"] = "trk_other0000001"
    manifest.write_text(json.dumps(third), encoding="utf-8")
    assert finalize(track_dir).ok
    fresh = json.loads(manifest.read_text(encoding="utf-8"))
    assert fresh["lyrics"]["revision"] == 0 and fresh["lyrics"]["offsetMs"] == 0 and fresh["createdAt"] != "2026-01-02T03:04:05Z"
