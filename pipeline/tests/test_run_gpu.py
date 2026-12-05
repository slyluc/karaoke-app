"""End-to-end runs of the real pipeline on the real GPU (``-m gpu``, about 20 minutes).

Audio: the contracts fixture mix and the locally synthesised speech clip. Nothing is
downloaded and nothing talks to YouTube or LRCLIB.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from conftest import ASSETS_DIR, PIPELINE_DIR, gpu_ready, parse_events, run_cli, write_request
from karaoke_contracts import Track
from karaoke_contracts.paths import FIXTURES_DIR
from karaoke_pipeline.gpu import query_gpu

pytestmark = [pytest.mark.gpu, pytest.mark.skipif(not gpu_ready(), reason="needs the GPU and the installed stage environments")]

STAGES = ["ingest", "separate", "split_vocals", "lyrics", "pitch", "finalize"]
VRAM_BUDGET_MB = 5500
TRUTH = json.loads((ASSETS_DIR / "speech_lines.json").read_text(encoding="utf-8"))
SPEECH_LYRICS = (ASSETS_DIR / "speech_lyrics.txt").read_text(encoding="utf-8")


# --------------------------------------------------------------------------- helpers


def pipeline(workdir: Path, *, env: dict[str, str] | None = None, **request: Any) -> tuple[int, list[Any], str]:
    request_path = write_request(workdir / "request.json", **request)
    proc = run_cli(["run", "--request", str(request_path), "--workdir", str(workdir)], env=env)
    (workdir / "last-stderr.log").write_bytes(proc.stderr)
    return proc.returncode, parse_events(proc.stdout), proc.stderr.decode("utf-8", errors="replace")


def assert_valid_track_dir(track_dir: Path) -> Track:
    """The acceptance check from the brief: ``python -m karaoke_contracts.validate <dir> --audio``."""
    proc = subprocess.run([sys.executable, "-m", "karaoke_contracts.validate", str(track_dir), "--audio"], capture_output=True, text=True)
    assert proc.returncode == 0 and proc.stdout.strip().endswith("OK"), proc.stdout + proc.stderr
    return Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))


def check_event_stream(events: list[Any], stages: list[str]) -> None:
    assert events, "no events"
    assert events[-1].event in ("done", "error")
    assert sum(1 for e in events if e.event in ("done", "error")) == 1
    starts = [e for e in events if e.event == "stage_start"]
    assert [e.stage.value for e in starts] == stages[: len(starts)]
    assert [e.index for e in starts] == list(range(1, len(starts) + 1))
    assert all(e.count == len(stages) for e in starts)
    open_stage = None
    for event in events:
        if event.event == "stage_start":
            assert open_stage is None
            open_stage = event.stage
        elif event.event in ("progress", "warning"):
            assert event.stage == open_stage
        elif event.event == "stage_done":
            assert event.stage == open_stage
            open_stage = None


def stems_sum_to_mix(track_dir: Path, track: Track) -> bool:
    mix, _ = sf.read(str(track_dir / "work" / "source.wav"), dtype="int16", always_2d=True)
    total = np.zeros(mix.shape, dtype=np.int32)
    for stem in (track.audio.stems.instrumental, track.audio.stems.lead, track.audio.stems.backing):
        if stem is not None:
            data, _ = sf.read(str(track_dir / stem.path), dtype="int16", always_2d=True)
            total += data
    return bool(np.array_equal(total, mix.astype(np.int32)))


def clone_through(src: Path, dst: Path, stages: tuple[str, ...]) -> Path:
    """Copy the intermediates and markers of the given finished stages into a new track directory."""
    files = {"ingest": ["source.wav", "ingest.json"], "separate": ["vocals.wav"], "split_vocals": ["lead.wav"]}
    (dst / "work" / "markers").mkdir(parents=True)
    for stage in stages:
        shutil.copy2(src / "work" / "markers" / f"{stage}.json", dst / "work" / "markers" / f"{stage}.json")
        for name in files.get(stage, []):
            shutil.copy2(src / "work" / name, dst / "work" / name)
    return dst


def words_of(track: Track) -> list[str]:
    return [w.text.lower().strip(".,!?") for line in track.lyrics.lines for w in line.words]


# --------------------------------------------------------------------------- a finished track, shared


@pytest.fixture(scope="module")
def speech_track(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    """One complete run on the speech clip: no lyrics given, language auto-detected."""
    workdir = tmp_path_factory.mktemp("speech") / "trk_test00000001"
    workdir.mkdir()
    started = time.monotonic()
    code, events, stderr = pipeline(workdir, uploadPath=str(ASSETS_DIR / "speech_mix.flac"), job={"language": None, "title": "Speech clip"})
    return {"dir": workdir, "code": code, "events": events, "stderr": stderr, "seconds": time.monotonic() - started}


def test_full_run_on_the_speech_clip(speech_track: dict[str, Any]) -> None:
    workdir, events = speech_track["dir"], speech_track["events"]
    assert speech_track["code"] == 0, speech_track["stderr"][-3000:]
    check_event_stream(events, STAGES)
    assert events[-1].event == "done" and events[-1].track_id == "trk_test00000001" and events[-1].manifest == "track.json"
    assert [e.stage.value for e in events if e.event == "stage_done"] == STAGES
    assert not any(e.skipped for e in events if e.event == "stage_done")
    assert not [e for e in events if e.event == "warning"], [e for e in events if e.event == "warning"]

    track = assert_valid_track_dir(workdir)
    assert track.title == "Speech clip" and track.source.kind == "upload" and track.source.filename == "speech_mix.flac"
    assert abs(track.duration_sec - 32.0) < 0.01
    assert track.language == "en"
    assert track.audio.stems.backing is not None and track.pitch is not None
    assert track.audio.loudness_lufs is not None
    assert stems_sum_to_mix(workdir, track)
    assert set(track.pipeline.stage_sec) == set(STAGES)
    assert track.pipeline.models["separate"] == "bs_roformer_vocals_resurrection_unwa.ckpt"
    assert track.pipeline.models["split_vocals"] == "mel_band_roformer_karaoke_becruily.ckpt"
    assert "large-v3" in track.pipeline.models["lyrics"] and "int8" in track.pipeline.models["lyrics"]
    assert track.pipeline.warnings == []

    # Lyrics: the six spoken lines, in order, each starting where it really starts.
    assert track.lyrics.status.value == "aligned" and track.lyrics.source.value == "transcribed"
    expected = [w.lower() for line in SPEECH_LYRICS.splitlines() for w in line.split()]
    got = words_of(track)
    matched = sum(1 for a, b in zip(expected, got) if a == b)
    assert len(got) == len(expected) and matched >= 0.9 * len(expected), got
    assert len(track.lyrics.lines) == len(TRUTH)
    for line, truth in zip(track.lyrics.lines, TRUTH):
        assert abs(line.start - truth["start"]) < 0.3, (line.text, line.start, truth)
        assert abs(line.end - truth["end"]) < 0.5, (line.text, line.end, truth)

    # Pitch: voiced while the voice speaks, silent in the gaps.
    pitch = json.loads((workdir / "pitch.json").read_text(encoding="utf-8"))
    assert pitch["hopMs"] == 16.0 and abs(len(pitch["f0"]) * 0.016 - 32.0) < 0.1
    f0 = np.array(pitch["f0"])
    during = f0[int(2.2 / 0.016) : int(4.4 / 0.016)]
    gap = f0[int(9.0 / 0.016) : int(10.6 / 0.016)]
    assert np.count_nonzero(during) > 0.4 * len(during) and np.count_nonzero(gap) < 0.1 * len(gap)
    voiced = during[during > 0]
    assert 60 < float(np.median(voiced)) < 300  # a male speaking voice

    # VRAM stayed inside the budget for the whole card.
    peaks = json.loads((workdir / "work" / "vram.json").read_text(encoding="utf-8"))
    assert set(peaks) == {"separate", "split_vocals", "lyrics"}
    assert max(peaks.values()) < VRAM_BUDGET_MB, peaks
    print(f"\nVRAM peaks (MB, whole card): {peaks}; run took {speech_track['seconds']:.0f} s; stage seconds {track.pipeline.stage_sec}")


def test_running_again_reuses_every_stage(speech_track: dict[str, Any]) -> None:
    workdir = speech_track["dir"]
    before = (workdir / "track.json").read_bytes()
    started = time.monotonic()
    code, events, stderr = pipeline(workdir, uploadPath=str(ASSETS_DIR / "speech_mix.flac"), job={"language": None, "title": "Speech clip"})
    assert code == 0, stderr[-2000:]
    check_event_stream(events, STAGES)
    done = [e for e in events if e.event == "stage_done"]
    assert [e.stage.value for e in done] == STAGES and all(e.skipped for e in done)
    assert (workdir / "track.json").read_bytes() == before
    assert time.monotonic() - started < 30


def test_realign_from_stems_and_manifest_alone(speech_track: dict[str, Any], tmp_path: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    shutil.copytree(speech_track["dir"], workdir)
    shutil.rmtree(workdir / "work")  # the server may delete it after a finished run
    before = json.loads((workdir / "track.json").read_text(encoding="utf-8"))
    files_before = {p.relative_to(workdir).as_posix(): p.read_bytes() for p in workdir.rglob("*") if p.is_file() and p.name not in ("track.json", "request.json", "last-stderr.log")}

    new_text = SPEECH_LYRICS.replace("morning sun", "evening sun") + "\n[Outro]\n"
    request = dict(uploadPath=None, onlyStages=["lyrics", "finalize"], job={"lyricsText": new_text, "language": "en"})
    code, events, stderr = pipeline(workdir, **request)
    assert code == 0, stderr[-3000:]
    check_event_stream(events, ["lyrics", "finalize"])
    assert events[-1].event == "done"

    track = assert_valid_track_dir(workdir)
    after = json.loads((workdir / "track.json").read_text(encoding="utf-8"))
    assert after["lyrics"]["revision"] == before["lyrics"]["revision"] + 1 == 1
    assert after["lyrics"]["source"] == "provided" and after["lyrics"]["status"] == "aligned"
    assert [line["text"] for line in after["lyrics"]["lines"]] == [line for line in new_text.splitlines() if line and not line.startswith("[")]
    for line, truth in zip(track.lyrics.lines, TRUTH):
        assert abs(line.start - truth["start"]) < 0.3
    for key in ("schemaVersion", "id", "title", "artist", "durationSec", "createdAt", "thumbnail", "source", "audio", "pitch"):
        assert after[key] == before[key], key
    assert after["pipeline"]["models"]["separate"] == before["pipeline"]["models"]["separate"]
    files_after = {p.relative_to(workdir).as_posix(): p.read_bytes() for p in workdir.rglob("*") if p.is_file() and not p.relative_to(workdir).as_posix().startswith("work/") and p.name not in ("track.json", "request.json", "last-stderr.log")}
    assert files_after == files_before  # stems and pitch.json are byte-for-byte untouched

    # The same request again is a new re-align, not a skipped one.
    code, events, _ = pipeline(workdir, **request)
    assert code == 0
    assert json.loads((workdir / "track.json").read_text(encoding="utf-8"))["lyrics"]["revision"] == 2


def test_fixture_mix_with_pasted_lyrics(tmp_path: Path) -> None:
    fixture_request = json.loads((FIXTURES_DIR / "requests" / "pipeline.upload.json").read_text(encoding="utf-8"))
    workdir = tmp_path / fixture_request["trackId"]
    workdir.mkdir()
    code, events, stderr = pipeline(
        workdir,
        trackId=fixture_request["trackId"],
        uploadPath=str(FIXTURES_DIR / "audio" / "demo_mix.flac"),
        job={k: fixture_request["job"][k] for k in ("lyricsText", "language", "title", "artist")},
    )
    assert code == 0, stderr[-3000:]
    check_event_stream(events, STAGES)
    track = assert_valid_track_dir(workdir)
    assert track.id == fixture_request["trackId"] and track.title == "Demo song (synthetic)" and track.artist == "The Test Tones"
    assert abs(track.duration_sec - 32.0) < 0.01
    assert stems_sum_to_mix(workdir, track)
    # Synthetic tones are not singing: whatever the models make of them, the result is a valid, honest track.
    codes = [w.split(":", 1)[0] for w in track.pipeline.warnings]
    assert [e.code for e in events if e.event == "warning"] == codes
    if track.lyrics.status.value == "none":
        assert track.lyrics.lines == [] and ("ALIGNMENT_FAILED" in codes or "NO_VOCALS_DETECTED" in codes)
    else:
        assert track.lyrics.source.value == "provided"
    print(f"\nfixture mix: lyrics {track.lyrics.status.value}, backing {track.audio.stems.backing is not None}, pitch {track.pitch is not None}, warnings {codes}")


def test_forced_oom_walks_the_ladder_and_records_it(speech_track: dict[str, Any], tmp_path: Path) -> None:
    workdir = clone_through(speech_track["dir"], tmp_path / "trk_test00000001", ("ingest",))
    code, events, stderr = pipeline(
        workdir,
        uploadPath=str(ASSETS_DIR / "speech_mix.flac"),
        job={"language": "en"},
        env={"KARAOKE_FORCE_OOM": "separate:2,split_vocals:1:hard,lyrics:1"},
    )
    assert code == 0, stderr[-3000:]
    check_event_stream(events, STAGES)
    warnings = [(e.stage.value, e.code) for e in events if e.event == "warning"]
    assert warnings == [("separate", "VRAM_FALLBACK"), ("separate", "VRAM_FALLBACK"), ("split_vocals", "VRAM_FALLBACK"), ("lyrics", "VRAM_FALLBACK")]
    track = assert_valid_track_dir(workdir)
    assert track.pipeline.warnings == [f"{e.code}: {e.message}" for e in events if e.event == "warning"]
    assert all("memory" in w for w in track.pipeline.warnings)
    markers = {s: json.loads((workdir / "work" / "markers" / f"{s}.json").read_text(encoding="utf-8"))["result"] for s in ("separate", "split_vocals", "lyrics")}
    assert markers["separate"]["segmentSize"] == 256 and markers["split_vocals"]["segmentSize"] == 512
    assert markers["lyrics"]["step"].endswith("batch 1")
    assert len(track.lyrics.lines) == len(TRUTH) and stems_sum_to_mix(workdir, track)
    assert [e for e in events if e.event == "stage_done"][0].skipped  # ingest was reused


def test_failures_that_do_not_stop_a_song(speech_track: dict[str, Any], tmp_path: Path) -> None:
    """Backing split and lyrics fail on every step: the track is still produced, with warnings."""
    workdir = clone_through(speech_track["dir"], tmp_path / "trk_test00000001", ("ingest", "separate"))
    code, events, stderr = pipeline(
        workdir,
        uploadPath=str(ASSETS_DIR / "speech_mix.flac"),
        job={"language": None, "title": "Speech clip"},
        env={"KARAOKE_FORCE_OOM": "split_vocals:99,lyrics:99"},
    )
    assert code == 0, stderr[-3000:]
    codes = [(e.stage.value, e.code) for e in events if e.event == "warning"]
    assert ("split_vocals", "BACKING_SPLIT_FAILED") in codes and ("lyrics", "ALIGNMENT_FAILED") in codes
    assert ("split_vocals", "CPU_FALLBACK") in codes and ("lyrics", "MODEL_FALLBACK") in codes
    track = assert_valid_track_dir(workdir)
    assert track.audio.stems.backing is None and not (workdir / "stems" / "backing.flac").exists()
    assert track.lyrics.status.value == "none" and track.lyrics.source.value == "none" and track.lyrics.lines == []
    assert track.pitch is not None  # pitch still works from the unsplit vocals
    assert stems_sum_to_mix(workdir, track)
    assert any(w.startswith("BACKING_SPLIT_FAILED:") for w in track.pipeline.warnings)


def test_out_of_memory_everywhere_is_a_retryable_error(speech_track: dict[str, Any], tmp_path: Path) -> None:
    workdir = clone_through(speech_track["dir"], tmp_path / "trk_test00000001", ("ingest",))
    code, events, _ = pipeline(workdir, uploadPath=str(ASSETS_DIR / "speech_mix.flac"), env={"KARAOKE_FORCE_OOM": "separate:99"})
    assert code == 1
    check_event_stream(events, STAGES)
    error = events[-1]
    assert error.event == "error" and error.code.value == "GPU_OOM" and error.retryable and error.stage.value == "separate"
    assert "memory" in error.message
    assert [e.code for e in events if e.event == "warning"] == ["VRAM_FALLBACK", "VRAM_FALLBACK", "CPU_FALLBACK"]
    assert not (workdir / "track.json").exists()


def test_split_and_pitch_switched_off(speech_track: dict[str, Any], tmp_path: Path) -> None:
    workdir = clone_through(speech_track["dir"], tmp_path / "trk_test00000001", ("ingest", "separate"))
    code, events, stderr = pipeline(
        workdir,
        uploadPath=str(ASSETS_DIR / "speech_mix.flac"),
        job={"language": "en", "lyricsText": SPEECH_LYRICS, "options": {"splitBacking": False, "pitch": False}},
    )
    assert code == 0, stderr[-3000:]
    check_event_stream(events, STAGES)
    assert [e for e in events if e.event == "warning"] == []
    track = assert_valid_track_dir(workdir)
    assert track.audio.stems.backing is None and track.pitch is None
    assert not (workdir / "pitch.json").exists() and not (workdir / "stems" / "backing.flac").exists()
    assert track.lyrics.source.value == "provided" and len(track.lyrics.lines) == len(TRUTH)
    assert stems_sum_to_mix(workdir, track)
    done = {e.stage.value: e.skipped for e in events if e.event == "stage_done"}
    assert done["ingest"] and done["separate"] and not done["split_vocals"]


def test_online_lyrics_with_a_stubbed_lrclib(speech_track: dict[str, Any], tmp_path: Path) -> None:
    """options.useLrclib against a local stub of LRCLIB's documented answer (no network)."""
    workdir = clone_through(speech_track["dir"], tmp_path / "trk_test00000001", ("ingest", "separate", "split_vocals"))
    synced = "\n".join(f"[00:{t['start']:05.2f}] {t['text']}" for t in TRUTH)
    stub = tmp_path / "lrclib.json"
    calls = tmp_path / "lrclib-calls.log"
    stub.write_text(json.dumps({"status": 200, "log": str(calls), "body": {"id": 1, "trackName": "Morning Sun", "artistName": "The Voices", "duration": 32, "instrumental": False, "plainLyrics": SPEECH_LYRICS, "syncedLyrics": synced}}), encoding="utf-8")
    request = dict(uploadPath=str(ASSETS_DIR / "speech_mix.flac"), job={"language": "en", "title": "Morning Sun", "artist": "The Voices", "options": {"useLrclib": True}})

    code, events, stderr = pipeline(workdir, env={"KARAOKE_LRCLIB_STUB": str(stub)}, **request)
    assert code == 0, stderr[-3000:]
    assert [e for e in events if e.event == "warning"] == []
    track = assert_valid_track_dir(workdir)
    assert track.lyrics.source.value == "lrclib" and track.lyrics.status.value == "aligned"
    assert [line.text for line in track.lyrics.lines] == [t["text"] for t in TRUTH]
    for line, truth in zip(track.lyrics.lines, TRUTH):
        assert abs(line.start - truth["start"]) < 0.3 and abs(line.end - truth["end"]) < 0.5
    assert "lyrics" not in track.pipeline.models  # synced lyrics with a known language need no Whisper
    assert track.pipeline.models["lyrics.align"] == "WAV2VEC2_ASR_BASE_960H"
    (call,) = [json.loads(line) for line in calls.read_text(encoding="utf-8").splitlines()]
    assert call["url"] == "https://lrclib.net/api/get?track_name=Morning+Sun&artist_name=The+Voices&duration=32"
    assert call["headers"]["User-Agent"] == "karaoke-app/0.1"

    # Not found: the lyrics are transcribed instead, and the miss is recorded.
    stub.write_text(json.dumps({"status": 404, "body": {"code": 404, "name": "TrackNotFound", "message": "Failed to find specified track"}}), encoding="utf-8")
    request["job"]["title"] = "Unknown Song"  # a new lookup
    code, events, stderr = pipeline(workdir, env={"KARAOKE_LRCLIB_STUB": str(stub)}, **request)
    assert code == 0, stderr[-3000:]
    assert [(e.stage.value, e.code) for e in events if e.event == "warning"] == [("lyrics", "LRCLIB_MISS")]
    track = assert_valid_track_dir(workdir)
    assert track.lyrics.source.value == "transcribed" and len(track.lyrics.lines) == len(TRUTH)
    assert [w.split(":")[0] for w in track.pipeline.warnings] == ["LRCLIB_MISS"]


# --------------------------------------------------------------------------- killing it


def _children(pid: int) -> list[int]:
    out = subprocess.run(
        ["powershell", "-NoProfile", "-Command", f"Get-CimInstance Win32_Process -Filter \"ParentProcessId={pid}\" | ForEach-Object {{ $_.ProcessId }}"],
        capture_output=True,
        text=True,
        timeout=60,
    )
    return [int(x) for x in out.stdout.split() if x.strip().isdigit()]


def _alive(pid: int) -> bool:
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], capture_output=True, text=True, timeout=60)
    return str(pid) in out.stdout


def test_kill_mid_stage_leaves_no_manifest_and_resumes(tmp_path: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    request = dict(uploadPath=str(ASSETS_DIR / "speech_mix.flac"), job={"language": "en"})
    request_path = write_request(workdir / "request.json", **request)
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    proc = subprocess.Popen(
        [sys.executable, "-m", "karaoke_pipeline", "run", "--request", str(request_path), "--workdir", str(workdir)],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        cwd=str(PIPELINE_DIR),
        env=env,
    )
    assert proc.stdout is not None
    seen: list[dict[str, Any]] = []
    for raw in proc.stdout:
        event = json.loads(raw)
        seen.append(event)
        # The separation model is loaded and working on the card.
        if event["event"] == "progress" and event["stage"] == "separate" and event["progress"] >= 0.3:
            break
    else:
        pytest.fail(f"the run ended before it could be killed: {seen[-3:]}")
    children = _children(proc.pid)
    assert children, "the separate stage should be running in a child process"

    proc.kill()  # the runner only; its stage child must die with it
    proc.wait(timeout=30)
    deadline = time.monotonic() + 20
    while any(_alive(pid) for pid in children) and time.monotonic() < deadline:
        time.sleep(0.5)
    assert not any(_alive(pid) for pid in children), "stage processes outlived the runner"

    assert not (workdir / "track.json").exists()
    assert (workdir / "work" / "markers" / "ingest.json").is_file()
    assert not (workdir / "work" / "markers" / "separate.json").exists()
    assert not (workdir / "work" / "vocals.wav").exists()
    free_before_resume = query_gpu()
    assert free_before_resume is not None and free_before_resume.free_mb > 3500, "VRAM was not released after the kill"

    code, events, stderr = pipeline(workdir, **request)
    assert code == 0, stderr[-3000:]
    check_event_stream(events, STAGES)
    done = {e.stage.value: e.skipped for e in events if e.event == "stage_done"}
    assert done == {"ingest": True, "separate": False, "split_vocals": False, "lyrics": False, "pitch": False, "finalize": False}
    track = assert_valid_track_dir(workdir)
    assert len(track.lyrics.lines) == len(TRUTH)
