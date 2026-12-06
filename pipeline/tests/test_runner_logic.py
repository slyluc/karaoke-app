"""The runner's own logic (events, markers, resume, re-align, error handling) without a GPU.

``ingest`` and ``finalize`` run for real as child processes; the three ML stage children
are replaced by a stand-in that writes plausible files, so these tests take seconds.
"""
from __future__ import annotations

import io
import json
import shutil
from pathlib import Path
from typing import Any

import pytest
import soundfile as sf

from conftest import write_request
from karaoke_contracts import Track, parse_pipeline_event
from karaoke_contracts.validate import validate_track
from karaoke_pipeline import runner
from karaoke_pipeline.events import Emitter
from karaoke_pipeline.stageproc import ChildOutcome
from karaoke_stagekit.lyrics_text import parse_lyrics_text, split_words, spread_words

STAGES = ["ingest", "separate", "split_vocals", "lyrics", "pitch", "finalize"]


class FakeMl:
    """Stands in for the sep and lyrics environments."""

    def __init__(self, real) -> None:  # noqa: ANN001
        self.real = real
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.fail: dict[str, list[ChildOutcome]] = {}  # stage -> outcomes to return first
        self.vocal_gain = 0.4

    def __call__(self, ctx, stage, env_name, module, params, *, offline, sample_vram=False):  # noqa: ANN001
        if env_name == "runner":
            return self.real(ctx, stage, env_name, module, params, offline=offline, sample_vram=sample_vram)
        self.calls.append((stage.value, dict(params)))
        queued = self.fail.get(stage.value)
        if queued:
            return queued.pop(0)
        ctx.emitter.progress(0.5, "pretending")
        if module == "karaoke_sep.separate":
            data, sr = sf.read(params["input"], dtype="float32", always_2d=True)
            gain = self.vocal_gain if stage.value == "separate" else 0.5
            sf.write(params["output"], data * gain, sr, format="WAV", subtype="FLOAT")
            rms_db = -20.0 if gain > 0 else -120.0
            return ChildOutcome(ok=True, exit_code=0, result={"model": params["model"], "segmentSize": params.get("segmentSize"), "device": params["device"], "rmsDb": rms_db}, vram_peak_mb=3000 if sample_vram else None, vram_baseline_mb=600)
        if module == "karaoke_sep.pitch":
            frames = int(sf.info(params["input"]).duration * 1000 / 16)
            Path(params["output"]).write_text(json.dumps({"hopMs": 16.0, "f0": [200.0] * frames}), encoding="utf-8")
            return ChildOutcome(ok=True, exit_code=0, result={"model": "swift-f0 fake", "frames": frames})
        if module == "karaoke_lyrics.stage":
            duration = sf.info(params["input"]).duration
            texts = parse_lyrics_text(params.get("lyricsText")) or ["made up words", "by the fake transcriber"]
            lines = []
            for i, text in enumerate(texts):
                start = 1.0 + i * (duration - 2.0) / len(texts)
                lines.append({"text": text, "words": spread_words(split_words(text), start, start + 1.0, 0.9)})
            source = "provided" if params.get("lyricsText") else "transcribed"
            Path(params["output"]).write_text(json.dumps({"status": "aligned", "source": source, "language": params.get("language") or "en", "lines": lines}), encoding="utf-8")
            if params.get("useLrclib"):
                ctx.warn(stage, "LRCLIB_MISS", "No lyrics were found online for this song.")
            return ChildOutcome(ok=True, exit_code=0, result={"status": "aligned", "source": source, "language": "en", "models": {"lyrics": "fake whisper", "align": "fake align"}, "modelKeys": ["whisper/fake"]})
        raise AssertionError(module)


@pytest.fixture
def fake_ml(monkeypatch: pytest.MonkeyPatch) -> FakeMl:
    fake = FakeMl(runner._run_stage_child)
    monkeypatch.setattr(runner, "_run_stage_child", fake)
    monkeypatch.setattr(runner, "_wait_for_vram", lambda need_mb: 5400)
    monkeypatch.setattr(runner, "kill_children_with_parent", lambda: False)
    return fake


def run(workdir: Path, **request: Any) -> tuple[int, list[Any]]:
    request.setdefault("modelsDir", str(workdir.parent / "models"))
    request_path = write_request(workdir / "request.json", **request)
    stream = io.StringIO()
    emitter = Emitter(stream)
    try:
        code = runner._run(request_path, workdir, emitter)
    finally:
        emitter.close()
    return code, [parse_pipeline_event(line) for line in stream.getvalue().splitlines()]


def done_flags(events: list[Any]) -> dict[str, bool]:
    return {e.stage.value: e.skipped for e in events if e.event == "stage_done"}


def oom() -> ChildOutcome:
    return ChildOutcome(ok=False, exit_code=3, fail={"kind": "oom", "code": "GPU_OOM", "message": "CUDA out of memory", "retryable": True}, oom=True)


# --------------------------------------------------------------------------- the happy path


def test_full_run_then_everything_is_reused(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    request = dict(uploadPath=str(demo_mix), job={"lyricsText": "First line here\nSecond line there", "title": "My Title", "artist": "Me"})
    code, events = run(workdir, **request)
    assert code == 0, events[-1]
    assert [e.event for e in events if e.event != "progress"] == ["stage_start", "stage_done"] * 6 + ["done"]
    assert [(e.index, e.count) for e in events if e.event == "stage_start"] == [(i, 6) for i in range(1, 7)]
    assert done_flags(events) == {s: False for s in STAGES}
    # A progress of 1.0 closes every stage, as in the contract fixtures.
    for i, event in enumerate(events):
        if event.event == "stage_done":
            assert events[i - 1].event == "progress" and events[i - 1].progress == 1.0

    doc = json.loads((workdir / "track.json").read_text(encoding="utf-8"))
    assert validate_track(doc, track_dir=workdir, check_audio=True) == []
    track = Track.model_validate(doc)
    assert (track.title, track.artist, track.source.filename) == ("My Title", "Me", "demo_mix.flac")
    assert [line.text for line in track.lyrics.lines] == ["First line here", "Second line there"]
    assert track.audio.stems.backing is not None and track.pitch is not None
    assert track.pipeline.models == {"separate": "bs_roformer_vocals_resurrection_unwa.ckpt", "split_vocals": "mel_band_roformer_karaoke_becruily.ckpt", "lyrics": "fake whisper", "lyrics.align": "fake align", "pitch": "swift-f0 fake"}
    assert set(track.pipeline.stage_sec) == set(STAGES)
    assert [name for name, _ in fake_ml.calls] == ["separate", "split_vocals", "lyrics", "pitch"]
    separate_params = fake_ml.calls[0][1]
    assert separate_params["overlap"] == 2 and separate_params["segmentSize"] is None and separate_params["device"] == "cuda"
    assert json.loads((tmp_path / "models" / "karaoke-models.json").read_text(encoding="utf-8")).keys() >= {"whisper/fake", "audio-separator/bs_roformer_vocals_resurrection_unwa.ckpt"}

    fake_ml.calls.clear()
    before = (workdir / "track.json").read_bytes()
    code, events = run(workdir, **request)
    assert code == 0 and done_flags(events) == {s: True for s in STAGES}
    assert fake_ml.calls == [] and (workdir / "track.json").read_bytes() == before
    assert not [e for e in events if e.event == "progress"]


def test_changing_the_lyrics_reruns_only_what_depends_on_them(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    assert run(workdir, uploadPath=str(demo_mix), job={"lyricsText": "one two"})[0] == 0
    fake_ml.calls.clear()
    code, events = run(workdir, uploadPath=str(demo_mix), job={"lyricsText": "three four"})
    assert code == 0
    assert done_flags(events) == {"ingest": True, "separate": True, "split_vocals": True, "lyrics": False, "pitch": True, "finalize": False}
    assert [name for name, _ in fake_ml.calls] == ["lyrics"]
    assert json.loads((workdir / "track.json").read_text(encoding="utf-8"))["lyrics"]["lines"][0]["text"] == "three four"


def test_title_override_reruns_only_finalize(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    assert run(workdir, uploadPath=str(demo_mix))[0] == 0
    fake_ml.calls.clear()
    code, events = run(workdir, uploadPath=str(demo_mix), job={"title": "Renamed"})
    assert code == 0 and fake_ml.calls == []
    assert done_flags(events) == {**{s: True for s in STAGES}, "finalize": False}
    assert json.loads((workdir / "track.json").read_text(encoding="utf-8"))["title"] == "Renamed"


def test_resume_after_a_stage_was_interrupted(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    crash = ChildOutcome(ok=False, exit_code=1, crashed=True)
    # The lyrics child dies on every rung (as if the run had been killed there).
    fake_ml.fail["lyrics"] = [ChildOutcome(ok=False, exit_code=4, fail={"kind": "error", "code": "DISK_FULL", "message": "The disk is full.", "retryable": True})]
    code, events = run(workdir, uploadPath=str(demo_mix))
    assert code == 1 and events[-1].event == "error" and events[-1].code.value == "DISK_FULL" and events[-1].stage.value == "lyrics"
    assert not (workdir / "track.json").exists()
    assert (workdir / "work" / "markers" / "split_vocals.json").is_file() and not (workdir / "work" / "markers" / "lyrics.json").exists()
    del crash

    fake_ml.calls.clear()
    code, events = run(workdir, uploadPath=str(demo_mix))
    assert code == 0
    assert done_flags(events) == {"ingest": True, "separate": True, "split_vocals": True, "lyrics": False, "pitch": False, "finalize": False}
    assert [name for name, _ in fake_ml.calls] == ["lyrics", "pitch"]


def test_a_missing_output_invalidates_its_marker_and_everything_after(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    assert run(workdir, uploadPath=str(demo_mix))[0] == 0
    (workdir / "work" / "vocals.wav").unlink()
    fake_ml.calls.clear()
    code, events = run(workdir, uploadPath=str(demo_mix))
    assert code == 0
    assert done_flags(events) == {"ingest": True, "separate": False, "split_vocals": False, "lyrics": False, "pitch": False, "finalize": False}


# --------------------------------------------------------------------------- warnings and degradation


def test_ladder_warnings_reach_the_manifest_and_survive_a_resume(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    fake_ml.fail["separate"] = [oom(), oom()]
    fake_ml.fail["pitch"] = [ChildOutcome(ok=False, exit_code=1, crashed=True)]
    code, events = run(workdir, uploadPath=str(demo_mix), job={"options": {"useLrclib": True}})
    assert code == 0
    warnings = [(e.stage.value, e.code) for e in events if e.event == "warning"]
    assert warnings == [("separate", "VRAM_FALLBACK"), ("separate", "VRAM_FALLBACK"), ("lyrics", "LRCLIB_MISS"), ("pitch", "PITCH_FAILED")]
    track = Track.model_validate_json((workdir / "track.json").read_text(encoding="utf-8"))
    assert [w.split(":")[0] for w in track.pipeline.warnings] == ["VRAM_FALLBACK", "VRAM_FALLBACK", "LRCLIB_MISS", "PITCH_FAILED"]
    assert track.pitch is None and not (workdir / "pitch.json").exists()
    assert [p["segmentSize"] for name, p in fake_ml.calls if name == "separate"] == [None, 512, 256]

    # Only finalize runs again: the warnings come back from the stage markers.
    (workdir / "work" / "markers" / "finalize.json").unlink()
    code, events = run(workdir, uploadPath=str(demo_mix), job={"options": {"useLrclib": True}})
    assert code == 0 and not [e for e in events if e.event == "warning"]
    assert done_flags(events) == {**{s: True for s in STAGES}, "finalize": False}
    again = Track.model_validate_json((workdir / "track.json").read_text(encoding="utf-8"))
    assert again.pipeline.warnings == track.pipeline.warnings

    # With the online lookup switched on, a new title means a new lookup: lyrics run again.
    code, events = run(workdir, uploadPath=str(demo_mix), job={"options": {"useLrclib": True}, "title": "Another title"})
    assert code == 0 and done_flags(events)["lyrics"] is False and done_flags(events)["separate"] is True


def test_no_vocals_gives_an_instrumental_track(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    fake_ml.vocal_gain = 0.0
    code, events = run(workdir, uploadPath=str(demo_mix), job={"lyricsText": "words that are never sung"})
    assert code == 0
    assert [(e.stage.value, e.code) for e in events if e.event == "warning"] == [("separate", "NO_VOCALS_DETECTED")]
    assert [name for name, _ in fake_ml.calls] == ["separate"]  # nothing else needs the GPU
    track = Track.model_validate_json((workdir / "track.json").read_text(encoding="utf-8"))
    assert validate_track(track, track_dir=workdir, check_audio=True) == []
    assert track.lyrics.status.value == "none" and track.audio.stems.backing is None and track.pitch is None


def test_separation_out_of_memory_everywhere_is_an_error(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    fake_ml.fail["separate"] = [oom() for _ in range(10)]
    code, events = run(workdir, uploadPath=str(demo_mix))
    assert code == 1
    error = events[-1]
    assert (error.event, error.code.value, error.stage.value, error.retryable) == ("error", "GPU_OOM", "separate", True)
    assert not (workdir / "track.json").exists()
    assert not [e for e in events if e.event == "stage_done" and e.stage.value == "separate"]


# --------------------------------------------------------------------------- re-align and partial runs


def test_realign_bumps_the_revision_and_needs_no_work_dir(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    assert run(workdir, uploadPath=str(demo_mix), job={"lyricsText": "old words"})[0] == 0
    shutil.rmtree(workdir / "work")
    stems = {p.name: p.read_bytes() for p in (workdir / "stems").iterdir()}
    fake_ml.calls.clear()

    request = dict(uploadPath=None, onlyStages=["lyrics", "finalize"], job={"lyricsText": "new words now"})
    code, events = run(workdir, **request)
    assert code == 0, events[-1]
    assert [(e.stage.value, e.index, e.count) for e in events if e.event == "stage_start"] == [("lyrics", 1, 2), ("finalize", 2, 2)]
    (name, params), = fake_ml.calls
    assert name == "lyrics" and Path(params["input"]) == workdir / "stems" / "lead.flac"
    doc = json.loads((workdir / "track.json").read_text(encoding="utf-8"))
    assert doc["lyrics"]["revision"] == 1 and doc["lyrics"]["lines"][0]["text"] == "new words now"
    assert {p.name: p.read_bytes() for p in (workdir / "stems").iterdir()} == stems
    assert validate_track(doc, track_dir=workdir, check_audio=True) == []

    code, _ = run(workdir, **request)  # same request again: a new re-align
    assert code == 0 and json.loads((workdir / "track.json").read_text(encoding="utf-8"))["lyrics"]["revision"] == 2


def test_failed_realign_keeps_the_old_lyrics(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000001"
    assert run(workdir, uploadPath=str(demo_mix), job={"lyricsText": "old words"})[0] == 0
    before = (workdir / "track.json").read_bytes()
    fake_ml.fail["lyrics"] = [oom() for _ in range(10)]
    code, events = run(workdir, uploadPath=None, onlyStages=["lyrics", "finalize"], job={"lyricsText": "new words"})
    assert code == 1 and events[-1].code.value == "ALIGNMENT_FAILED" and "previous lyrics" in events[-1].message
    assert (workdir / "track.json").read_bytes() == before


def test_partial_run_without_prerequisites_is_explained(tmp_path: Path, fake_ml: FakeMl) -> None:
    workdir = tmp_path / "trk_test00000001"
    code, events = run(workdir, uploadPath=None, onlyStages=["lyrics", "finalize"])
    assert code == 1 and events[-1].event == "error" and events[-1].code.value == "INTERNAL"
    assert "Process the whole song first" in events[-1].message


# --------------------------------------------------------------------------- bad input


def test_unreadable_request(tmp_path: Path, fake_ml: FakeMl) -> None:
    workdir = tmp_path / "trk"
    workdir.mkdir()
    (workdir / "request.json").write_text('{"trackId": "not-a-track-id", "surprise": 1}', encoding="utf-8")
    stream = io.StringIO()
    emitter = Emitter(stream)
    code = runner._run(workdir / "request.json", workdir, emitter)
    emitter.close()
    (event,) = [parse_pipeline_event(line) for line in stream.getvalue().splitlines()]
    assert code == 1 and event.event == "error" and event.code.value == "INTERNAL" and event.stage is None

    stream = io.StringIO()
    emitter = Emitter(stream)
    assert runner._run(workdir / "missing.json", workdir, emitter) == 1
    emitter.close()


def test_ingest_errors_pass_through_with_their_code(tmp_path: Path, fake_ml: FakeMl) -> None:
    workdir = tmp_path / "trk_test00000001"
    bad = tmp_path / "notes.mp3"
    bad.write_text("not audio", encoding="utf-8")
    code, events = run(workdir, uploadPath=str(bad))
    assert code == 1
    assert (events[-1].code.value, events[-1].stage.value, events[-1].retryable) == ("UNSUPPORTED_MEDIA", "ingest", False)
    assert [e.event for e in events if e.event != "progress"] == ["stage_start", "error"]


def test_youtube_source_sets_the_video_id(tmp_path: Path, fake_ml: FakeMl, fake_ytdlp_env) -> None:
    fake_ytdlp_env("ok")
    workdir = tmp_path / "trk_test00000001"
    url = "https://youtu.be/abcdefghijk?si=xyz"
    code, events = run(workdir, uploadPath=None, job={"source": {"kind": "youtube", "url": url}})
    assert code == 0, events[-1]
    track = Track.model_validate_json((workdir / "track.json").read_text(encoding="utf-8"))
    assert (track.source.kind, track.source.url, track.source.video_id) == ("youtube", url, "abcdefghijk")
    assert (track.title, track.artist) == ("Demo Song", "The Test Tones")
    assert track.thumbnail == "thumbnail.jpg" and (workdir / "thumbnail.jpg").is_file()
    assert validate_track(track, track_dir=workdir, check_audio=True) == []


def test_not_enough_disk_space(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import collections

    usage = collections.namedtuple("usage", "total used free")
    monkeypatch.setattr(runner.shutil, "disk_usage", lambda path: usage(10**12, 10**12, 200 * 2**20))
    code, events = run(tmp_path / "trk_test00000001", uploadPath=str(demo_mix))
    assert code == 1 and events[-1].code.value == "DISK_FULL" and events[-1].retryable
    assert "200 MB" in events[-1].message


def test_realign_with_hand_set_line_starts_passes_them_to_the_lyrics_stage(tmp_path: Path, fake_ml: FakeMl, demo_mix: Path) -> None:
    workdir = tmp_path / "trk_test00000002"
    assert run(workdir, uploadPath=str(demo_mix), job={"lyricsText": "first line\nsecond line"})[0] == 0
    fake_ml.calls.clear()
    synced = [{"text": "first line", "start": 1.25}, {"text": "second line", "start": 4.5}]
    job = {"lyricsText": "first line\nsecond line", "syncedLines": synced}
    assert run(workdir, uploadPath=None, onlyStages=["lyrics", "finalize"], job=job)[0] == 0
    (name, params), = fake_ml.calls
    assert name == "lyrics" and params["syncedLines"] == synced

    # Different taps are different work: the stage runs again rather than reusing the last result.
    fake_ml.calls.clear()
    moved = [{"text": "first line", "start": 1.5}, {"text": "second line", "start": 4.5}]
    assert run(workdir, uploadPath=None, onlyStages=["lyrics", "finalize"], job={**job, "syncedLines": moved})[0] == 0
    assert [c[0] for c in fake_ml.calls] == ["lyrics"]
