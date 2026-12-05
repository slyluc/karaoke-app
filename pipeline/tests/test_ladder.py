"""The out-of-memory ladder, the stage child protocol and the event emitter. No GPU needed."""
from __future__ import annotations

import io
import json
import time
from pathlib import Path

import pytest

from karaoke_contracts import PipelineRequest, Stage, parse_pipeline_event
from karaoke_pipeline import config, runner
from karaoke_pipeline.config import CPU_FALLBACK, MODEL_FALLBACK, VRAM_FALLBACK, Step
from karaoke_pipeline.events import Emitter
from karaoke_pipeline.stageproc import run_child
from karaoke_pipeline.state import ModelManifest, Workspace
from karaoke_stagekit.proto import looks_like_oom, parse_force_oom

FAKE = "tests.fake_stage"


def make_ctx(tmp_path: Path) -> tuple[runner.Context, io.StringIO]:
    stream = io.StringIO()
    request = PipelineRequest.model_validate(
        {
            "trackId": "trk_test00000001",
            "job": {"source": {"kind": "upload", "uploadId": "upl_test00000001"}},
            "uploadPath": None,
            "modelsDir": str(tmp_path / "models"),
        }
    )
    ws = Workspace(tmp_path / "track")
    ws.ensure()
    (tmp_path / "models").mkdir(exist_ok=True)
    emitter = Emitter(stream)
    ctx = runner.Context(request=request, ws=ws, emitter=emitter, models_dir=tmp_path / "models", manifest=ModelManifest(tmp_path / "models"))
    emitter.stage_start(Stage.SEPARATE, 1, 1)
    return ctx, stream


def ladder(*kinds: str, log: Path | None = None) -> list[Step]:
    """A four-rung ladder shaped like the real ones, with a behaviour per rung."""
    shape = [
        ("own segment size", "cuda", 3000, None, None),
        ("segment size 512", "cuda", 2000, VRAM_FALLBACK, "Trying again in smaller pieces."),
        ("smaller model", "cuda", 1000, MODEL_FALLBACK, "Using a smaller model."),
        ("processor (CPU)", "cpu", 0, CPU_FALLBACK, "The processor is doing it instead."),
    ]
    steps = []
    for kind, (label, device, need, warning, message) in zip(kinds, shape):
        settings = {"fake": kind, "label": label, "device": device}
        if log is not None:
            settings["log"] = str(log)
        steps.append(Step(label, settings, need, warning, message, models=(f"fake/{label}",)))
    return steps


def events_of(stream: io.StringIO) -> list:
    return [parse_pipeline_event(line) for line in stream.getvalue().splitlines()]


def warnings_of(stream: io.StringIO) -> list[tuple[str, str]]:
    return [(e.code, e.message) for e in events_of(stream) if e.event == "warning"]


@pytest.fixture(autouse=True)
def plenty_of_vram(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runner, "_wait_for_vram", lambda need_mb: 5400)
    monkeypatch.delenv("KARAOKE_FORCE_OOM", raising=False)


# --------------------------------------------------------------------------- ladder


def test_first_rung_succeeds_without_warnings(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("ok", "ok", "ok", "ok"))
    assert outcome.ok and step.label == "own segment size"
    assert warnings_of(stream) == []
    assert ctx.manifest.has_all(("fake/own segment size",))


def test_steps_down_on_oom_and_records_each_step(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    log = tmp_path / "attempts.log"
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("oom", "oom", "ok", "ok", log=log))
    assert outcome.ok and step.label == "smaller model"
    attempts = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert [a["attempt"] for a in attempts] == [1, 2, 3]
    assert [a["label"] for a in attempts] == ["own segment size", "segment size 512", "smaller model"]
    assert [code for code, _ in warnings_of(stream)] == [VRAM_FALLBACK, MODEL_FALLBACK]
    assert [code for code, _ in ctx.stage_warnings(Stage.SEPARATE)] == [VRAM_FALLBACK, MODEL_FALLBACK]


def test_oom_that_kills_the_process_is_detected_from_stderr(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("hardoom", "ok", "ok", "ok"))
    assert outcome.ok and step.label == "segment size 512"
    assert [code for code, _ in warnings_of(stream)] == [VRAM_FALLBACK]


def test_silent_crash_on_a_gpu_rung_steps_down(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("crash", "crash", "crash", "ok"))
    assert outcome.ok and step.label == "processor (CPU)"
    assert [code for code, _ in warnings_of(stream)] == [VRAM_FALLBACK, MODEL_FALLBACK, CPU_FALLBACK]


def test_silent_crash_on_the_cpu_rung_is_an_error(tmp_path: Path) -> None:
    ctx, _ = make_ctx(tmp_path)
    with pytest.raises(runner.PipelineError) as info:
        runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("oom", "oom", "oom", "crash"))
    assert str(info.value.code) == "INTERNAL" and info.value.retryable


def test_every_rung_out_of_memory(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    with pytest.raises(runner.LadderExhausted):
        runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("oom", "oom", "oom", "oom"))
    assert [code for code, _ in warnings_of(stream)] == [VRAM_FALLBACK, MODEL_FALLBACK, CPU_FALLBACK]


def test_other_failures_stop_the_ladder(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    log = tmp_path / "attempts.log"
    with pytest.raises(runner.PipelineError) as info:
        runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("error", "ok", "ok", "ok", log=log))
    assert str(info.value.code) == "UNSUPPORTED_MEDIA" and info.value.message == "This file cannot be used."
    assert len(log.read_text(encoding="utf-8").splitlines()) == 1
    assert warnings_of(stream) == []


def test_missing_fallback_model_is_skipped(tmp_path: Path) -> None:
    ctx, stream = make_ctx(tmp_path)
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("oom", "oom", "nomodel", "ok"))
    assert outcome.ok and step.label == "processor (CPU)"


def test_missing_first_choice_model_is_an_error(tmp_path: Path) -> None:
    ctx, _ = make_ctx(tmp_path)
    with pytest.raises(runner.PipelineError) as info:
        runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("nomodel", "ok", "ok", "ok"))
    assert str(info.value.code) == "MODEL_DOWNLOAD_FAILED" and info.value.retryable


def test_low_free_vram_starts_lower_with_a_warning(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runner, "_wait_for_vram", lambda need_mb: 2100)
    ctx, stream = make_ctx(tmp_path)
    log = tmp_path / "attempts.log"
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("ok", "ok", "ok", "ok", log=log))
    assert step.label == "segment size 512"
    assert len(log.read_text(encoding="utf-8").splitlines()) == 1
    (code, message), = warnings_of(stream)
    assert code == VRAM_FALLBACK and "2100 MB" in message


def test_pick_start() -> None:
    steps = ladder("ok", "ok", "ok", "ok")
    assert runner._pick_start(steps, None) == 0
    assert runner._pick_start(steps, 6000) == 0
    assert runner._pick_start(steps, 2999) == 1
    assert runner._pick_start(steps, 1500) == 2
    # Too little for every GPU rung: still try the lightest GPU rung before the processor.
    assert runner._pick_start(steps, 200) == 2


def test_forced_oom_hook(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KARAOKE_FORCE_OOM", "separate:2,lyrics:1")
    ctx, stream = make_ctx(tmp_path)
    log = tmp_path / "attempts.log"
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("ok", "ok", "ok", "ok", log=log))
    assert outcome.ok and step.label == "smaller model"
    # The forced failures happen before the stage code runs, so only the third attempt is logged.
    assert [json.loads(line)["attempt"] for line in log.read_text(encoding="utf-8").splitlines()] == [3]
    assert [code for code, _ in warnings_of(stream)] == [VRAM_FALLBACK, MODEL_FALLBACK]


def test_forced_oom_hook_hard_mode(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KARAOKE_FORCE_OOM", "separate:1:hard")
    ctx, stream = make_ctx(tmp_path)
    outcome, step = runner.run_ladder(ctx, Stage.SEPARATE, "runner", FAKE, {}, ladder("ok", "ok", "ok", "ok"))
    assert outcome.ok and step.label == "segment size 512"


def test_real_ladders_are_well_formed() -> None:
    for build in (config.separate_ladder, config.split_ladder, config.lyrics_ladder):
        steps = build()
        assert steps[0].warning is None and steps[0].on_gpu
        assert not steps[-1].on_gpu and steps[-1].warning == CPU_FALLBACK and steps[-1].need_mb == 0
        gpu_needs = [s.need_mb for s in steps if s.on_gpu]
        assert gpu_needs == sorted(gpu_needs, reverse=True)
        for step in steps[1:]:
            assert step.warning in (VRAM_FALLBACK, MODEL_FALLBACK, CPU_FALLBACK) and step.message
        # Hardware rule: nothing may ask for half precision.
        assert all("16" not in str(s.settings.get("computeType", "")) for s in steps)
    assert [s.settings["segmentSize"] for s in config.separate_ladder()] == [None, 512, 256, 256]
    assert [s.settings["segmentSize"] for s in config.split_ladder()] == [None, 512, 256, 256, 256]
    assert [s.settings["batchSize"] for s in config.lyrics_ladder()] == [2, 1, 1, 1]


# --------------------------------------------------------------------------- protocol


def test_parse_force_oom() -> None:
    assert parse_force_oom(None) == {}
    assert parse_force_oom("separate") == {"separate": (1, "soft")}
    assert parse_force_oom("separate:2, lyrics:1:hard") == {"separate": (2, "soft"), "lyrics": (1, "hard")}
    assert parse_force_oom("split_vocals:x:weird") == {"split_vocals": (1, "soft")}


@pytest.mark.parametrize(
    "text",
    [
        "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 20.00 MiB",
        "RuntimeError: CUDA error: out of memory",
        "RuntimeError: cuDNN error: CUDNN_STATUS_ALLOC_FAILED",
        "RuntimeError: CUDA failed with error out of memory",
        "numpy._core._exceptions._ArrayMemoryError: Unable to allocate 3.1 GiB",
        "RuntimeError: [enforce fail at alloc_cpu.cpp:116] data. DefaultCPUAllocator: not enough memory",
    ],
)
def test_oom_texts_are_recognised(text: str) -> None:
    assert looks_like_oom(text)


def test_ordinary_errors_are_not_oom() -> None:
    assert not looks_like_oom("FileNotFoundError: [Errno 2] No such file or directory: 'vocals.wav'")
    assert not looks_like_oom("ValueError: Model file not found in supported model files")


def test_library_output_on_stdout_does_not_corrupt_the_protocol(tmp_path: Path) -> None:
    progress: list[float] = []
    outcome = run_child("runner", FAKE, {"stage": "separate", "attempt": 1, "fake": "garbage"}, models_dir=None, offline=True, on_progress=lambda p, m: progress.append(p))
    assert outcome.ok and outcome.result["attempt"] == 1
    assert progress == [0.1, 1.0]
    assert "a library printed this to stdout" in outcome.stderr_tail
    assert "straight to file descriptor 1" in outcome.stderr_tail


def test_child_gets_offline_and_telemetry_settings(tmp_path: Path) -> None:
    outcome = run_child("runner", FAKE, {"stage": "separate", "attempt": 1}, models_dir=tmp_path, offline=True)
    assert outcome.ok and outcome.result["offline"] is True
    outcome = run_child("runner", FAKE, {"stage": "separate", "attempt": 1}, models_dir=tmp_path, offline=False)
    assert outcome.ok and outcome.result["offline"] is False


def test_missing_environment_is_reported_plainly(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("KARAOKE_SEP_PYTHON", str(tmp_path / "nope" / "python.exe"))
    outcome = run_child("sep", "karaoke_sep.probe", {"stage": "x", "attempt": 1}, models_dir=None, offline=True)
    assert not outcome.ok and "not installed" in outcome.fail["message"]


# --------------------------------------------------------------------------- emitter


def test_emitter_writes_valid_events_and_one_terminal_event() -> None:
    stream = io.StringIO()
    emitter = Emitter(stream)
    emitter.stage_start(Stage.INGEST, 1, 2)
    emitter.progress(0.5, "halfway")
    emitter.progress(7.0)  # clamped
    emitter.warning("VRAM_FALLBACK", "smaller pieces")
    emitter.stage_done(Stage.INGEST, 1.23456)
    emitter.error("GPU_OOM", "out of memory", stage=Stage.SEPARATE, retryable=True)
    emitter.done("trk_test00000001")  # ignored: a terminal event was already sent
    emitter.progress(0.9)  # ignored
    emitter.close()
    events = events_of(stream)
    assert [e.event for e in events] == ["stage_start", "progress", "progress", "warning", "stage_done", "error"]
    assert events[2].progress == 1.0
    assert events[-1].code == "GPU_OOM" and events[-1].retryable and events[-1].stage == Stage.SEPARATE
    for line in stream.getvalue().splitlines():
        assert json.loads(line) and " " not in line.split('"message"')[0]


def test_emitter_heartbeat_repeats_progress_during_silence() -> None:
    stream = io.StringIO()
    emitter = Emitter(stream)
    emitter.stage_start(Stage.SEPARATE, 1, 1)
    emitter.progress(0.3, "chunk 3 of 10")
    time.sleep(2.8)
    emitter.stage_done(Stage.SEPARATE, 2.8)
    time.sleep(0.7)  # no heartbeat between stages
    emitter.close()
    events = events_of(stream)
    beats = [e for e in events if e.event == "progress"]
    assert len(beats) >= 2 and all(b.progress == 0.3 and b.message == "chunk 3 of 10" for b in beats)
    assert events[-1].event == "stage_done"


def test_stage_log_file_gets_everything_but_stderr_skips_progress_bars(tmp_path: Path, capfd: pytest.CaptureFixture[str]) -> None:
    from karaoke_pipeline.stageproc import _PROGRESS_BAR

    bars = [" 45%|####5     | 9/20 [00:41<00:50,  4.6s/it]", "100%|##########| 205M/205M [00:06<00:00, 32.0MiB/s]", "  0%|          | 0/4 [00:00<?, ?it/s]", "28.3kiB [00:00, ?iB/s]"]
    keep = ["2026-12-05 15:12:35,469 - INFO - mdxc_separator - MDXC Separator initialisation complete", "RuntimeError: CUDA out of memory", "Detected language: en (1.00) in first 30s of audio", "lyrics: 100% done"]
    assert all(_PROGRESS_BAR.search(line) for line in bars) and not any(_PROGRESS_BAR.search(line) for line in keep)

    log = tmp_path / "logs" / "separate.log"
    for attempt in (1, 2):
        outcome = run_child("runner", FAKE, {"stage": "separate", "attempt": attempt, "fake": "garbage"}, models_dir=None, offline=True, log_path=log)
        assert outcome.ok
    text = log.read_text(encoding="utf-8")
    assert text.count("a library printed this to stdout") == 2 and text.count("| 9/20 [") == 2
    assert "attempt 1 =====" in text and "attempt 2 =====" in text and text.count("===== exit code 0 =====") == 2
    forwarded = capfd.readouterr().err
    assert "[separate] a library printed this to stdout" in forwarded and "| 9/20 [" not in forwarded
