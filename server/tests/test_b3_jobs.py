"""B3: the job runner, driven by ``karaoke_contracts.fake_pipeline`` as a real subprocess."""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

import pytest
from karaoke_contracts import models as m
from karaoke_contracts.paths import DEMO_TRACK_ID, FIXTURES_DIR
from karaoke_contracts.validate import validate_track
from karaoke_contracts.ws import WS_EVENTS

from karaoke_server import jobs as jobs_module
from karaoke_server.proctree import process_alive

from .conftest import HELPERS_DIR, Harness, Spy

LAUNCHER = (sys.executable, str(HELPERS_DIR / "launcher.py"))
FLAKY = (sys.executable, str(HELPERS_DIR / "flaky.py"))
SCRIPTED = (sys.executable, str(HELPERS_DIR / "scripted.py"))


def youtube(video: str = "demo0000001", extra: str = "") -> dict[str, Any]:
    """A job request. The fake pipeline picks its scenario from markers in the URL."""
    return {"source": {"kind": "youtube", "url": f"https://www.youtube.com/watch?v={video}{extra}"}}


def submit(server: Harness, body: dict[str, Any], client: Any = None) -> dict[str, Any]:
    response = (client or server.local).post("/api/jobs", json=body)
    assert response.status_code == 202, response.text
    return response.json()["job"]


def wait_for_stage(server: Harness, job_id: str, stage: str, timeout: float = 30.0) -> dict[str, Any]:
    deadline = time.time() + timeout
    job: dict[str, Any] = {}
    while time.time() < deadline:
        job = server.local.get(f"/api/jobs/{job_id}").json()
        if job["status"] == "running" and job["stage"] == stage:
            return job
        assert job["status"] in ("queued", "running"), job
        time.sleep(0.03)
    raise AssertionError(f"job never reached stage {stage}: {job}")


def only_track_dir(server: Harness) -> Path:
    dirs = [p for p in server.config.library_dir.iterdir() if p.is_dir()]
    assert len(dirs) == 1, dirs
    return dirs[0]


def wait_dead(pids: list[int], timeout: float = 10.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not any(process_alive(pid) for pid in pids):
            return
        time.sleep(0.05)
    raise AssertionError(f"still running: {[pid for pid in pids if process_alive(pid)]}")


def job_events(spy: Spy, job_id: str) -> list[dict[str, Any]]:
    out = []
    for env in list(spy.inbox):
        payload = env["payload"]
        if env["type"].startswith("job.") and (payload.get("jobId") == job_id or payload.get("job", {}).get("id") == job_id):
            out.append(env)
    return out


# --------------------------------------------------------------------------- success


def test_successful_job_adds_a_valid_track(server: Harness) -> None:
    spy = server.spy()
    server.local.put("/api/settings", json=m.Settings(max_duration_sec=420).to_json_dict())

    created = server.phone().post("/api/jobs", json=json.loads((FIXTURES_DIR / "requests" / "job.youtube.json").read_text(encoding="utf-8")))
    assert created.status_code == 202
    queued = m.CreateJobResponse.model_validate(created.json()).job
    assert queued is not None and queued.status is m.JobStatus.QUEUED and queued.track_id is None

    done = m.Job.model_validate(server.wait_for_job(queued.id, {"completed", "failed"}))
    assert done.status is m.JobStatus.COMPLETED, done.error
    assert done.progress == 1.0 and done.stage is None and done.error is None and done.track_id is not None

    # the track is in the library and its directory is what the contract describes
    track_dir = server.config.library_dir / done.track_id
    track = m.Track.model_validate(server.local.get(f"/api/tracks/{done.track_id}").json())
    assert track.id == done.track_id and track.source.kind == "youtube"
    assert validate_track(json.loads((track_dir / "track.json").read_text(encoding="utf-8")), track_dir=track_dir) == []
    assert server.local.get(f"/media/{track.id}/{track.audio.stems.instrumental.path}").status_code == 200
    assert not (track_dir / "work").exists(), "work/ is deleted after a successful run"
    assert [t["id"] for t in server.local.get("/api/tracks").json()["tracks"]] == [track.id]

    # the request file the pipeline was given
    request = m.PipelineRequest.model_validate_json((track_dir / "request.json").read_text(encoding="utf-8"))
    assert request.track_id == track.id and request.only_stages is None and request.upload_path is None
    assert request.max_duration_sec == 420, "taken from the settings"
    assert Path(request.models_dir) == server.config.models_dir

    # broadcasts: queued, running, progress..., tracks.changed, job.completed
    spy.wait_for("job.completed")
    events = job_events(spy, queued.id)
    for env in events:
        WS_EVENTS[env["type"]].payload.model_validate(env["payload"])
        assert env["from"] == "server"
    kinds = [e["type"] for e in events]
    assert kinds[:2] == ["job.updated", "job.updated"] and kinds[-1] == "job.completed"
    assert [e["payload"]["job"]["status"] for e in events[:2]] == ["queued", "running"]
    progress = [e["payload"] for e in events if e["type"] == "job.progress"]
    assert progress and set(kinds[2:-1]) == {"job.progress"}
    assert {p["count"] for p in progress} == {6} and [p["stage"] for p in progress][0] == "ingest"
    assert progress[-1]["stage"] == "finalize" and progress[-1]["overall"] == 1.0
    for p in progress:
        assert p["overall"] == pytest.approx(((p["index"] - 1) + p["progress"]) / p["count"], abs=1e-3)
    overall = [p["overall"] for p in progress]
    assert overall == sorted(overall), "overall progress never goes backwards in a normal run"
    types = spy.types()
    assert types.index("tracks.changed") < types.index("job.completed")
    assert spy.of("tracks.changed")[-1]["payload"] == {"reason": "added", "trackId": track.id}
    assert spy.of("job.completed")[-1]["payload"]["trackId"] == track.id

    # the full pipeline log is kept on disk
    assert "fake pipeline: scenario=success" in (server.config.logs_dir / f"{queued.id}.log").read_text(encoding="utf-8")
    assert server.local.get("/api/jobs").json()["jobs"][0]["id"] == queued.id


def test_upload_job(server: Harness) -> None:
    audio = (FIXTURES_DIR / "audio" / "demo_mix.flac").read_bytes()
    upload = server.local.post("/api/uploads", files={"file": ("Party song.flac", audio, "audio/flac")}).json()
    stored = server.config.uploads_dir / upload["uploadId"] / "Party song.flac"

    body = {"source": {"kind": "upload", "uploadId": upload["uploadId"]}, "lyricsText": "la la la", "language": "en", "artist": "Us"}
    job = submit(server, body)
    assert submit(server, body)["id"] == job["id"], "the same upload is not processed twice at once"
    done = server.wait_for_job(job["id"], {"completed", "failed"})
    assert done["status"] == "completed", done["error"]

    track = m.Track.model_validate(server.local.get(f"/api/tracks/{done['trackId']}").json())
    assert track.source.kind == "upload" and track.source.filename == "Party song.flac"
    assert track.title == "Party song" and track.artist == "Us"
    request = m.PipelineRequest.model_validate_json((server.config.library_dir / track.id / "request.json").read_text(encoding="utf-8"))
    assert request.upload_path is not None and Path(request.upload_path) == stored
    assert request.job.lyrics_text == "la la la"
    assert not stored.parent.exists(), "the upload is removed once the track exists"

    gone = server.local.post("/api/jobs", json={"source": {"kind": "upload", "uploadId": "upl_missing00001"}})
    assert gone.status_code == 404 and gone.json()["error"]["code"] == "NOT_FOUND"


def test_fallback_warning_reaches_the_clients(server: Harness) -> None:
    spy = server.spy()
    job = submit(server, youtube("fallback001"))
    done = server.wait_for_job(job["id"], {"completed", "failed"})
    assert done["status"] == "completed"
    track = m.Track.model_validate(server.local.get(f"/api/tracks/{done['trackId']}").json())
    assert any("VRAM_FALLBACK" in warning for warning in track.pipeline.warnings)
    spy.wait_for("job.completed")
    messages = [e["payload"]["message"] for e in spy.of("job.progress")]
    assert "Out of GPU memory; retrying with segment size 256." in messages
    assert "VRAM_FALLBACK" in (server.config.logs_dir / f"{job['id']}.log").read_text(encoding="utf-8")


# --------------------------------------------------------------------------- failures


def test_pipeline_errors_fail_the_job_with_the_pipeline_code(server: Harness) -> None:
    spy = server.spy()
    unavailable = submit(server, youtube("abcdefghijk", "&x=fail-download"))
    failed = m.Job.model_validate(server.wait_for_job(unavailable["id"], {"completed", "failed"}))
    assert failed.status is m.JobStatus.FAILED and failed.error is not None
    assert failed.error.code is m.ErrorCode.VIDEO_UNAVAILABLE and failed.error.retryable is False
    assert failed.error.stage is m.Stage.INGEST and failed.error.message == "This video is not available."
    assert "fake pipeline: scenario=fail-download" in failed.error.details["log"]
    assert failed.error.details["exitCode"] == 1
    assert failed.track_id is None and server.local.get("/api/tracks").json()["tracks"] == []

    out_of_memory = submit(server, youtube("fail-oom001"))
    failed = m.Job.model_validate(server.wait_for_job(out_of_memory["id"], {"completed", "failed"}))
    assert failed.error is not None and failed.error.code is m.ErrorCode.GPU_OOM and failed.error.retryable is True
    assert failed.error.stage is m.Stage.SEPARATE and failed.stage is m.Stage.SEPARATE

    broadcast = spy.wait_for("job.failed", 2)
    for env in broadcast:
        WS_EVENTS["job.failed"].payload.model_validate(env["payload"])
    assert [e["payload"]["error"]["code"] for e in broadcast] == ["VIDEO_UNAVAILABLE", "GPU_OOM"]
    assert not spy.of("tracks.changed") and not spy.of("job.completed")


def test_crash_is_internal_and_retryable(server: Harness) -> None:
    job = submit(server, youtube("crash000001"))
    failed = m.Job.model_validate(server.wait_for_job(job["id"], {"completed", "failed"}))
    assert failed.status is m.JobStatus.FAILED and failed.error is not None
    assert failed.error.code is m.ErrorCode.INTERNAL and failed.error.retryable is True
    assert failed.error.details["exitCode"] == 3
    assert "[stdout] this line is not JSON" in failed.error.details["log"], "non-JSON lines are ignored but logged"
    assert "try again" in failed.error.message and "Traceback" not in failed.error.message
    assert failed.error.stage is m.Stage.SEPARATE


@pytest.mark.parametrize(
    ("mode", "expected"),
    [
        ("no-terminal", "crash"),
        ("done-exit-1", "crash"),
        ("done-no-manifest", "bad-result"),
        ("wrong-track", "bad-result"),
    ],
)
def test_misbehaving_pipelines_fail_as_internal(make_server: Callable[..., Harness], mode: str, expected: str) -> None:
    server = make_server(pipeline_cmd=SCRIPTED, pipeline_env={"KARAOKE_TEST_MODE": mode}).start()
    job = submit(server, youtube())
    failed = m.Job.model_validate(server.wait_for_job(job["id"], {"completed", "failed"}))
    assert failed.status is m.JobStatus.FAILED and failed.error is not None
    assert failed.error.code is m.ErrorCode.INTERNAL and failed.error.retryable is True
    assert f"scripted pipeline: mode={mode}" in failed.error.details["log"]
    if expected == "bad-result":
        assert failed.error.message == jobs_module.MSG_BAD_RESULT and failed.error.details["problems"]
    else:
        assert failed.error.message == jobs_module.MSG_CRASH
    assert server.local.get("/api/tracks").json()["tracks"] == []


def test_a_pipeline_that_does_not_exit_after_done_is_pushed_out(make_server: Callable[..., Harness]) -> None:
    server = make_server(pipeline_cmd=SCRIPTED, pipeline_env={"KARAOKE_TEST_MODE": "done-then-linger"}, job_exit_grace_sec=0.5).start()
    job = submit(server, youtube())
    done = server.wait_for_job(job["id"], {"completed", "failed"})
    assert done["status"] == "completed", done["error"]
    assert server.local.get(f"/api/tracks/{done['trackId']}").status_code == 200

    stuck = make_server(pipeline_cmd=SCRIPTED, pipeline_env={"KARAOKE_TEST_MODE": "error-then-linger"}, job_exit_grace_sec=0.5)
    stuck.config = stuck.config.with_changes(data_dir=stuck.config.data_dir.with_name("data dir 2"))
    stuck.start()
    failed = stuck.wait_for_job(submit(stuck, youtube())["id"], {"completed", "failed"})
    assert failed["status"] == "failed" and failed["error"]["code"] == "NO_VOCALS_DETECTED"
    assert failed["error"]["message"] == "No singing was found in this song."


def test_junk_output_does_not_disturb_a_run(make_server: Callable[..., Harness]) -> None:
    server = make_server(pipeline_cmd=SCRIPTED, pipeline_env={"KARAOKE_TEST_MODE": "noisy"}).start()
    job = submit(server, youtube())
    done = server.wait_for_job(job["id"], {"completed", "failed"})
    assert done["status"] == "completed", done["error"]
    log_text = (server.config.logs_dir / f"{job['id']}.log").read_text(encoding="utf-8")
    assert "not utf-8" in log_text and '"stage": "nonsense"' in log_text


def test_pipeline_that_cannot_start(make_server: Callable[..., Harness]) -> None:
    server = make_server(pipeline_cmd=("no-such-program-for-karaoke",)).start()
    failed = server.wait_for_job(submit(server, youtube())["id"], {"completed", "failed"})
    assert failed["status"] == "failed" and failed["error"]["code"] == "INTERNAL" and failed["error"]["retryable"] is True
    assert failed["error"]["message"] == jobs_module.MSG_SPAWN


def test_disk_full_is_checked_before_starting(make_server: Callable[..., Harness]) -> None:
    server = make_server(min_free_disk_gb=10_000_000.0).start()
    failed = m.Job.model_validate(server.wait_for_job(submit(server, youtube())["id"], {"completed", "failed"}))
    assert failed.error is not None and failed.error.code is m.ErrorCode.DISK_FULL and failed.error.retryable is True
    assert "free disk space" in failed.error.message
    assert list(server.config.library_dir.iterdir()) == [], "the pipeline was never started"


# --------------------------------------------------------------------------- hang: cancel and idle timeout


def test_cancel_kills_the_whole_process_tree(make_server: Callable[..., Harness]) -> None:
    server = make_server(pipeline_cmd=LAUNCHER).start()
    spy = server.spy()
    job = submit(server, youtube("hang0000001"))
    wait_for_stage(server, job["id"], "separate")
    pids = [int(p) for p in (only_track_dir(server) / "pids.txt").read_text(encoding="utf-8").split()]
    assert len(pids) == 2 and all(process_alive(pid) for pid in pids), "launcher and pipeline are both running"

    response = server.phone().delete(f"/api/jobs/{job['id']}")
    assert response.status_code == 200
    cancelled = m.Job.model_validate(response.json())
    assert cancelled.status is m.JobStatus.CANCELLED
    assert cancelled.error is not None and cancelled.error.code is m.ErrorCode.CANCELLED
    wait_dead(pids)

    updates = [e["payload"]["job"]["status"] for e in job_events(spy, job["id"]) if e["type"] == "job.updated"]
    assert updates == ["queued", "running", "cancelled"]
    assert not spy.of("job.failed")

    # cancelling again changes nothing, and the worker is still alive for the next job
    assert server.local.delete(f"/api/jobs/{job['id']}").json()["status"] == "cancelled"
    assert server.local.delete("/api/jobs/job_missing00001").status_code == 404
    next_job = submit(server, youtube("demo0000002"))
    assert server.wait_for_job(next_job["id"], {"completed", "failed"})["status"] == "completed"


def test_silence_for_too_long_is_a_hang(make_server: Callable[..., Harness]) -> None:
    # No waiting for a particular stage here: on a busy machine the fake pipeline may need
    # longer than the idle timeout just to start, which is the same outcome by another route.
    server = make_server(pipeline_cmd=LAUNCHER, job_idle_timeout_sec=2.0).start()
    job = submit(server, youtube("hang0000001"))
    failed = m.Job.model_validate(server.wait_for_job(job["id"], {"failed", "completed", "cancelled"}, timeout=60))
    assert failed.status is m.JobStatus.FAILED and failed.error is not None
    assert failed.error.code is m.ErrorCode.INTERNAL and failed.error.retryable is True
    assert failed.error.message == jobs_module.MSG_HUNG and failed.error.details["idleTimeoutSec"] == 2.0
    pids_file = only_track_dir(server) / "pids.txt"
    if failed.stage is m.Stage.SEPARATE:
        assert pids_file.is_file(), "the hang happened where the fake pipeline hangs"
    if pids_file.is_file():
        wait_dead([int(p) for p in pids_file.read_text(encoding="utf-8").split()])

    # the worker goes on with the next job
    next_job = submit(server, youtube("demo0000002"))
    assert server.wait_for_job(next_job["id"], {"completed", "failed"}, timeout=60)["status"] in ("completed", "failed")


def test_cancel_a_queued_job(server: Harness) -> None:
    blocker = submit(server, youtube("hang0000001"))
    waiting = submit(server, youtube("demo0000001"))
    wait_for_stage(server, blocker["id"], "separate")
    assert server.local.get(f"/api/jobs/{waiting['id']}").json()["status"] == "queued", "one job at a time"

    cancelled = server.local.delete(f"/api/jobs/{waiting['id']}").json()
    assert cancelled["status"] == "cancelled" and cancelled["error"]["code"] == "CANCELLED"
    assert server.local.delete(f"/api/jobs/{blocker['id']}").json()["status"] == "cancelled"
    time.sleep(0.3)
    assert server.local.get(f"/api/jobs/{waiting['id']}").json()["status"] == "cancelled", "it never ran"
    assert len([p for p in server.config.library_dir.iterdir()]) == 1, "only the blocker ever got a folder"


# --------------------------------------------------------------------------- one at a time


def test_jobs_run_strictly_one_after_another(server: Harness) -> None:
    spy = server.spy()
    ids = [submit(server, youtube(f"demo000000{n}"))["id"] for n in (1, 2, 3)]
    for job_id in ids:
        assert server.wait_for_job(job_id, {"completed", "failed"})["status"] == "completed"
    spy.wait_for("job.completed", 3)

    running: set[str] = set()
    order: list[str] = []
    for env in list(spy.inbox):
        if env["type"] == "job.updated" and env["payload"]["job"]["status"] == "running":
            assert not running, "a job started while another was still running"
            running.add(env["payload"]["job"]["id"])
            order.append(env["payload"]["job"]["id"])
        elif env["type"] in ("job.completed", "job.failed"):
            running.discard(env["payload"]["jobId"])
    assert order == ids, "first in, first out"
    listed = [j["id"] for j in server.local.get("/api/jobs").json()["jobs"]]
    assert listed == list(reversed(ids)), "newest first"


# --------------------------------------------------------------------------- de-duplication


def test_same_video_is_not_processed_twice(server: Harness) -> None:
    blocker = submit(server, youtube("hang0000001"))
    wait_for_stage(server, blocker["id"], "separate")

    # running: the same video in another URL form gives the same job
    again = server.local.post("/api/jobs", json={"source": {"kind": "youtube", "url": "https://youtu.be/hang0000001?si=share"}})
    assert again.status_code == 202 and again.json()["job"]["id"] == blocker["id"]

    # queued: same thing
    queued = submit(server, youtube("demo0000001"))
    same = server.phone().post("/api/jobs", json={"source": {"kind": "youtube", "url": "youtu.be/demo0000001"}})
    assert same.status_code == 202 and same.json()["job"]["id"] == queued["id"]
    assert len(server.local.get("/api/jobs").json()["jobs"]) == 2

    server.local.delete(f"/api/jobs/{blocker['id']}")
    done = server.wait_for_job(queued["id"], {"completed", "failed"})
    assert done["status"] == "completed"

    # in the library: 200 with the existing track, and no new job
    existing = server.local.post("/api/jobs", json=youtube("demo0000001", "&list=PLxyz&t=10s"))
    assert existing.status_code == 200
    body = m.CreateJobResponse.model_validate(existing.json())
    assert body.job is None and body.existing_track_id == done["trackId"]
    assert server.local.post("/api/jobs", json={"source": {"kind": "youtube", "url": "https://music.youtube.com/watch?v=demo0000001"}}).status_code == 200
    assert len(server.local.get("/api/jobs").json()["jobs"]) == 2

    # a cancelled job does not block a fresh attempt at the same video
    fresh = server.local.post("/api/jobs", json=youtube("hang0000001"))
    assert fresh.status_code == 202 and fresh.json()["job"]["id"] != blocker["id"]
    server.local.delete(f"/api/jobs/{fresh.json()['job']['id']}")


def test_library_tracks_from_disk_take_part_in_de_duplication(make_server: Callable[..., Harness]) -> None:
    server = make_server()
    server.install_track("trk_demo00000002")  # its manifest has source.videoId = demo0000002
    server.start()
    response = server.local.post("/api/jobs", json=youtube("demo0000002"))
    assert response.status_code == 200 and response.json() == {"job": None, "existingTrackId": "trk_demo00000002"}


# --------------------------------------------------------------------------- bad requests


def test_job_request_validation(server: Harness) -> None:
    missing_url = server.local.post("/api/jobs", json={"source": {"kind": "youtube"}})
    assert missing_url.status_code == 422 and missing_url.json()["error"]["code"] == "VALIDATION_ERROR"
    unknown = server.local.post("/api/jobs", json={**youtube(), "surprise": True})
    assert unknown.status_code == 422, "unknown fields are rejected"
    for not_a_link in ("hello there", "--exec=calc", "file:///C:/Windows/win.ini", "javascript:alert(1)"):
        refused = server.local.post("/api/jobs", json={"source": {"kind": "youtube", "url": not_a_link}})
        assert refused.status_code == 400 and refused.json()["error"]["code"] == "BAD_REQUEST", not_a_link
        assert "web link" in refused.json()["error"]["message"]
    assert server.local.get("/api/jobs").json()["jobs"] == []
    assert server.client().post("/api/jobs", json=youtube()).status_code == 401
    assert server.local.get("/api/jobs/job_missing00001").status_code == 404

    tidy = submit(server, {"source": {"kind": "youtube", "url": "  youtu.be/demo0000001 "}})
    assert tidy["request"]["source"]["url"] == "https://youtu.be/demo0000001"
    server.wait_for_job(tidy["id"], {"completed"})


# --------------------------------------------------------------------------- retry


def test_retry_reuses_the_track_directory(make_server: Callable[..., Harness]) -> None:
    server = make_server(pipeline_cmd=FLAKY).start()
    first = submit(server, youtube("demo0000001"))
    failed = server.wait_for_job(first["id"], {"completed", "failed"})
    assert failed["status"] == "failed" and failed["error"]["code"] == "GPU_OOM" and failed["error"]["retryable"] is True
    track_dir = only_track_dir(server)
    assert (track_dir / "work" / "runs.txt").read_text(encoding="utf-8") == "1", "work/ is kept after a failure"

    retried = server.phone().post(f"/api/jobs/{first['id']}/retry")
    assert retried.status_code == 202
    second = m.CreateJobResponse.model_validate(retried.json()).job
    assert second is not None and second.id != first["id"] and second.status is m.JobStatus.QUEUED
    assert second.request == m.Job.model_validate(failed).request

    done = server.wait_for_job(second.id, {"completed", "failed"})
    assert done["status"] == "completed", done["error"]
    assert done["trackId"] == track_dir.name, "the same track id and directory were used again"
    assert only_track_dir(server) == track_dir
    assert not (track_dir / "work").exists()
    assert server.local.get(f"/api/jobs/{first['id']}").json()["status"] == "failed", "the old job stays in the history"

    # nothing left to retry
    again = server.local.post(f"/api/jobs/{first['id']}/retry")
    assert again.status_code == 409 and again.json()["error"]["details"]["trackId"] == track_dir.name
    completed = server.local.post(f"/api/jobs/{second.id}/retry")
    assert completed.status_code == 409 and completed.json()["error"]["code"] == "CONFLICT"
    assert server.local.post("/api/jobs/job_missing00001/retry").status_code == 404


def test_retry_rules(server: Harness) -> None:
    job = submit(server, youtube("hang0000001"))
    wait_for_stage(server, job["id"], "separate")
    running = server.local.post(f"/api/jobs/{job['id']}/retry")
    assert running.status_code == 409, "only failed or cancelled jobs can be retried"
    server.local.delete(f"/api/jobs/{job['id']}")

    first_retry = server.local.post(f"/api/jobs/{job['id']}/retry").json()["job"]
    second_click = server.local.post(f"/api/jobs/{job['id']}/retry").json()["job"]
    assert first_retry["id"] == second_click["id"] != job["id"], "a double click does not start two retries"
    wait_for_stage(server, first_retry["id"], "separate")
    assert only_track_dir(server).name, "still a single track folder"
    server.local.delete(f"/api/jobs/{first_retry['id']}")


# --------------------------------------------------------------------------- restart recovery


def test_restart_recovery(server: Harness) -> None:
    running = submit(server, youtube("hang0000001"))
    queued = submit(server, youtube("demo0000001"))
    wait_for_stage(server, running["id"], "separate")
    track_dir = only_track_dir(server)

    server.restart()  # the pipeline is killed; the database still says "running"

    interrupted = m.Job.model_validate(server.local.get(f"/api/jobs/{running['id']}").json())
    assert interrupted.status is m.JobStatus.FAILED and interrupted.error is not None
    assert interrupted.error.code is m.ErrorCode.INTERNAL and interrupted.error.retryable is True
    assert interrupted.error.message == jobs_module.MSG_RESTARTED and interrupted.error.stage is m.Stage.SEPARATE

    resumed = server.wait_for_job(queued["id"], {"completed", "failed"})
    assert resumed["status"] == "completed", "a job that was queued is queued again and runs"

    assert track_dir.is_dir(), "the interrupted job's folder is kept for the retry"
    retry = server.local.post(f"/api/jobs/{running['id']}/retry")
    assert retry.status_code == 202
    retry_id = retry.json()["job"]["id"]
    wait_for_stage(server, retry_id, "separate")
    request = m.PipelineRequest.model_validate_json((track_dir / "request.json").read_text(encoding="utf-8"))
    assert request.track_id == track_dir.name
    server.local.delete(f"/api/jobs/{retry_id}")


def test_start_up_removes_folders_nobody_will_come_back_to(make_server: Callable[..., Harness]) -> None:
    server = make_server(pipeline_cmd=FLAKY).start()
    failed = server.wait_for_job(submit(server, youtube())["id"], {"failed"})
    kept = only_track_dir(server)
    orphan = server.config.library_dir / "trk_orphan000001"
    (orphan / "work").mkdir(parents=True)
    stale_upload = server.config.uploads_dir / "upl_stale0000001"
    stale_upload.mkdir()
    (stale_upload / "old.flac").write_bytes(b"fLaC")

    server.restart()
    assert kept.is_dir(), "a recently failed job keeps its folder so retry can reuse it"
    assert not orphan.exists(), "a folder without a manifest and without a job is removed"
    assert stale_upload.is_dir(), "a recent upload is kept"

    server.stop()
    server.config = server.config.with_changes(work_retention_days=0.0)
    server.start()
    assert not kept.exists() and not stale_upload.exists(), "after the retention time they go"
    assert server.local.get(f"/api/jobs/{failed['id']}").json()["status"] == "failed"
    retried = server.local.post(f"/api/jobs/{failed['id']}/retry").json()["job"]
    assert server.wait_for_job(retried["id"], {"completed", "failed"})["status"] in ("completed", "failed")


# --------------------------------------------------------------------------- hold during playback


def test_hold_processing_during_playback(server: Harness) -> None:
    server.local.put("/api/settings", json=m.Settings(hold_processing_during_playback=True).to_json_dict())
    host = server.spy("host")
    playback = json.loads((FIXTURES_DIR / "ws" / "playback.state.json").read_text(encoding="utf-8"))["payload"]
    assert playback["status"] == "playing"

    def publish(status: str) -> None:
        async def send() -> None:
            await server.state.hub.receive(host.conn, {"v": 1, "type": "playback.state", "to": None, "payload": {**playback, "status": status}})

        server.call(send)

    publish("playing")
    job = submit(server, youtube())
    time.sleep(0.5)
    held = server.local.get(f"/api/jobs/{job['id']}").json()
    assert held["status"] == "queued" and held["message"] == jobs_module.MSG_HOLD
    assert list(server.config.library_dir.iterdir()) == [], "nothing was started while the song plays"
    assert [e["payload"]["job"]["message"] for e in host.of("job.updated")][-1] == jobs_module.MSG_HOLD

    publish("paused")
    assert server.wait_for_job(job["id"], {"completed", "failed"})["status"] == "completed"

    # with the switch off, playback does not hold anything
    publish("playing")
    server.local.put("/api/settings", json=m.Settings().to_json_dict())
    other = submit(server, youtube("demo0000002"))
    assert server.wait_for_job(other["id"], {"completed", "failed"})["status"] == "completed"


def test_hold_ends_when_the_host_disconnects(server: Harness) -> None:
    server.local.put("/api/settings", json=m.Settings(hold_processing_during_playback=True).to_json_dict())
    host = server.spy("host")
    playback = json.loads((FIXTURES_DIR / "ws" / "playback.state.json").read_text(encoding="utf-8"))["payload"]

    async def play() -> None:
        await server.state.hub.receive(host.conn, {"v": 1, "type": "playback.state", "to": None, "payload": playback})

    async def leave() -> None:
        await server.state.hub.leave(host.conn)

    server.call(play)
    job = submit(server, youtube())
    time.sleep(0.3)
    assert server.local.get(f"/api/jobs/{job['id']}").json()["status"] == "queued"
    server.call(leave)  # the cached state still says "playing", but nobody is playing any more
    assert server.wait_for_job(job["id"], {"completed", "failed"})["status"] == "completed"


# --------------------------------------------------------------------------- re-align


def test_realign_runs_only_the_lyrics_stages(make_server: Callable[..., Harness]) -> None:
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    server.start()
    spy = server.spy()
    track_dir = server.config.library_dir / DEMO_TRACK_ID
    before = m.Track.model_validate(server.local.get(f"/api/tracks/{DEMO_TRACK_ID}").json())

    # one edit first, so the revision is 1 and a backup of the first version exists
    update = json.loads((FIXTURES_DIR / "rest" / "lyrics-update.json").read_text(encoding="utf-8"))
    assert server.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update).json()["lyrics"]["revision"] == 1

    body = json.loads((FIXTURES_DIR / "rest" / "realign.json").read_text(encoding="utf-8"))
    accepted = server.phone().post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=body)
    assert accepted.status_code == 202
    job = m.CreateJobResponse.model_validate(accepted.json()).job
    assert job is not None and job.track_id == DEMO_TRACK_ID and job.request.lyrics_text == body["lyricsText"]
    assert job.request.title == before.title and job.request.artist == before.artist

    done = server.wait_for_job(job.id, {"completed", "failed"})
    assert done["status"] == "completed" and done["trackId"] == DEMO_TRACK_ID, done["error"]

    request = m.PipelineRequest.model_validate_json((track_dir / "request.json").read_text(encoding="utf-8"))
    assert request.only_stages == [m.Stage.LYRICS, m.Stage.FINALIZE] and request.track_id == DEMO_TRACK_ID
    assert request.upload_path is None

    after = m.Track.model_validate(server.local.get(f"/api/tracks/{DEMO_TRACK_ID}").json())
    assert after.lyrics.revision == 2, "re-align always moves the revision forward"
    assert json.loads((track_dir / "track.json").read_text(encoding="utf-8"))["lyrics"]["revision"] == 2
    original = m.Lyrics.model_validate_json((track_dir / "lyrics.original.json").read_text(encoding="utf-8"))
    assert original == before.lyrics, "the first version is still the backup"
    assert [t["id"] for t in server.local.get("/api/tracks").json()["tracks"]] == [DEMO_TRACK_ID]

    spy.wait_for("job.completed")
    progress = [e["payload"] for e in job_events(spy, job.id) if e["type"] == "job.progress"]
    assert {p["stage"] for p in progress} == {"lyrics", "finalize"} and {p["count"] for p in progress} == {2}
    assert spy.of("tracks.changed")[-1]["payload"] == {"reason": "updated", "trackId": DEMO_TRACK_ID}

    blank = server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json={"lyricsText": "   \n "})
    assert blank.status_code == 422
    assert server.local.post("/api/tracks/trk_missing00001/realign", json=body).status_code == 404
    assert server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json={}).status_code == 422



def test_realign_with_hand_set_line_starts(make_server: Callable[..., Harness]) -> None:
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    server.start()
    track_dir = server.config.library_dir / DEMO_TRACK_ID
    synced = [{"text": "Testing one two three", "start": 4.0}, {"text": "Every word should light on time", "start": 8.5}]
    body = {"lyricsText": "Testing one two three" + chr(10) + "Every word should light on time", "language": "en", "syncedLines": synced}
    accepted = server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=body)
    assert accepted.status_code == 202
    job = m.CreateJobResponse.model_validate(accepted.json()).job
    assert job is not None and [line.model_dump() for line in job.request.synced_lines or []] == synced
    done = server.wait_for_job(job.id, {"completed", "failed"})
    assert done["status"] == "completed", done["error"]
    request = m.PipelineRequest.model_validate_json((track_dir / "request.json").read_text(encoding="utf-8"))
    assert [(line.text, line.start) for line in request.job.synced_lines or []] == [(s["text"], s["start"]) for s in synced]

    out_of_order = {**body, "syncedLines": list(reversed(synced))}
    assert server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=out_of_order).status_code == 422
    negative = {**body, "syncedLines": [{"text": "x", "start": -1}]}
    assert server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=negative).status_code == 422


def test_a_track_is_locked_while_a_job_works_on_it(make_server: Callable[..., Harness]) -> None:
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    manifest = server.config.library_dir / DEMO_TRACK_ID / "track.json"
    doc = json.loads(manifest.read_text(encoding="utf-8"))
    # A source link with the "hang" marker makes the fake pipeline hang during re-align.
    doc["source"] = {"kind": "youtube", "url": "https://www.youtube.com/watch?v=hang0000009", "videoId": "hang0000009", "filename": None}
    manifest.write_text(json.dumps(doc), encoding="utf-8")
    server.start()

    body = {"lyricsText": "one line\nanother line", "language": None}
    job = server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=body).json()["job"]
    assert job["request"]["source"]["url"].endswith("hang0000009") and job["request"]["language"] == "en"
    # The fake pipeline hangs in "separate", which a two-stage run never reaches: it simply
    # finishes. So block the worker with a hanging job first and let the re-align wait behind it.
    server.wait_for_job(job["id"], {"completed", "failed"})

    blocker = submit(server, youtube("hang0000001"))
    wait_for_stage(server, blocker["id"], "separate")
    waiting = server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=body).json()["job"]
    assert server.local.get(f"/api/jobs/{waiting['id']}").json()["status"] == "queued"

    update = json.loads((FIXTURES_DIR / "rest" / "lyrics-update.json").read_text(encoding="utf-8"))
    update["baseRevision"] = server.local.get(f"/api/tracks/{DEMO_TRACK_ID}").json()["lyrics"]["revision"]
    edit = server.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert edit.status_code == 409 and edit.json()["error"]["code"] == "CONFLICT"
    assert "being processed" in edit.json()["error"]["message"]
    second = server.local.post(f"/api/tracks/{DEMO_TRACK_ID}/realign", json=body)
    assert second.status_code == 409
    delete = server.local.delete(f"/api/tracks/{DEMO_TRACK_ID}")
    assert delete.status_code == 409 and manifest.is_file()

    # cancelling the waiting job unlocks the track; a cancelled re-align can be retried
    assert server.local.delete(f"/api/jobs/{waiting['id']}").json()["status"] == "cancelled"
    assert server.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update).status_code == 200
    retried = server.local.post(f"/api/jobs/{waiting['id']}/retry")
    assert retried.status_code == 202 and retried.json()["job"]["trackId"] == DEMO_TRACK_ID
    server.local.delete(f"/api/jobs/{blocker['id']}")
    assert server.wait_for_job(retried.json()["job"]["id"], {"completed", "failed"})["status"] == "completed"
