"""Mock server for frontend development: the REST API and WebSocket hub with no real backend.

    uv run --project contracts --extra mock python -m karaoke_contracts.mock_hub --port 8787

- Serves the fixture tracks (and their stems) through the real REST paths.
- ``POST /api/jobs`` runs the fake pipeline in-process and emits ``job.*`` events; put
  ``fail-download``, ``fail-oom``, ``fallback``, ``hang`` or ``crash`` in the URL to pick an outcome.
- ``/ws`` is the reference hub (``karaoke_contracts.hub.Hub``), so relay behaviour matches the real server.
- No authentication, plain HTTP, CORS open: for localhost development only.
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import shutil
import tempfile
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import ValidationError

from .fake_pipeline import CRASH, HANG, iter_events, materialize_track, pick_scenario
from .hub import Hub
from .models import (
    ApiError,
    CreateJobResponse,
    ErrorCode,
    ErrorInfo,
    EvDone,
    EvError,
    EvProgress,
    EvStageStart,
    GpuInfo,
    Health,
    Job,
    JobList,
    JobRequest,
    JobStatus,
    LyricsUpdate,
    PipelineHealth,
    PipelineRequest,
    RealignRequest,
    SessionInfo,
    Settings,
    Stage,
    Track,
    TrackList,
    TrackSummary,
    UploadResponse,
    new_job_id,
    new_track_id,
    new_upload_id,
)
from .paths import FIXTURES_DIR
from .ws import JobCompleted, JobFailed, JobProgress, JobUpdated, Role, TracksChanged


class ApiException(Exception):
    def __init__(self, status: int, code: ErrorCode, message: str) -> None:
        self.status, self.code, self.message = status, code, message


class MockState:
    def __init__(self, *, step_sec: float, join_url: str) -> None:
        self.step_sec = step_sec
        self.join_url = join_url
        self.data_dir = Path(tempfile.mkdtemp(prefix="karaoke-mock-"))
        self.tracks: dict[str, Track] = {}
        self.track_dirs: dict[str, Path] = {}
        self.jobs: dict[str, Job] = {}
        self.uploads: dict[str, str] = {}
        self.settings = Settings()
        self.pending: asyncio.Queue[tuple[str, PipelineRequest]] = asyncio.Queue()
        self.current: asyncio.Task[None] | None = None
        self.current_job_id: str | None = None
        self.hub = Hub(track_lookup=self._lookup)
        for track_dir in sorted((FIXTURES_DIR / "tracks").glob("trk_*")):
            track = Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))
            self.tracks[track.id] = track
            self.track_dirs[track.id] = track_dir

    def _lookup(self, track_id: str) -> tuple[str, str | None] | None:
        track = self.tracks.get(track_id)
        return (track.title, track.artist) if track else None

    def track(self, track_id: str) -> Track:
        track = self.tracks.get(track_id)
        if track is None:
            raise ApiException(404, ErrorCode.NOT_FOUND, f"no track {track_id}")
        return track

    def job(self, job_id: str) -> Job:
        job = self.jobs.get(job_id)
        if job is None:
            raise ApiException(404, ErrorCode.NOT_FOUND, f"no job {job_id}")
        return job


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def _run_job(state: MockState, job: Job, request: PipelineRequest) -> None:
    hub = state.hub
    job.status, job.updated_at = JobStatus.RUNNING, _now()
    await hub.broadcast("job.updated", JobUpdated(job=job))
    index = count = 1
    workdir = state.data_dir / request.track_id
    realign = request.only_stages is not None
    try:
        for event in iter_events(request, pick_scenario(request)):
            if event == HANG:
                await asyncio.sleep(3600)
                return
            if event == CRASH:
                await _fail(state, job, ErrorInfo(code=ErrorCode.INTERNAL, message="The pipeline stopped unexpectedly.", stage=job.stage, retryable=True))
                return
            if isinstance(event, EvStageStart):
                index, count, job.stage = event.index, event.count, event.stage
            elif isinstance(event, EvProgress):
                job.progress = round(((index - 1) + event.progress) / count, 4)
                job.message, job.updated_at = event.message, _now()
                await hub.broadcast(
                    "job.progress",
                    JobProgress(job_id=job.id, stage=event.stage, index=index, count=count, progress=event.progress, overall=job.progress, message=event.message),
                )
            elif isinstance(event, EvError):
                await _fail(state, job, ErrorInfo(code=event.code, message=event.message, stage=event.stage, retryable=event.retryable))
                return
            elif isinstance(event, EvDone):
                if realign:
                    track = state.track(request.track_id)
                    track.lyrics.revision += 1
                    reason = "updated"
                else:
                    track = materialize_track(request, workdir)
                    state.tracks[track.id], state.track_dirs[track.id] = track, workdir
                    reason = "added"
                job.status, job.progress, job.track_id = JobStatus.COMPLETED, 1.0, track.id
                job.stage, job.message, job.updated_at = None, None, _now()
                await hub.broadcast("tracks.changed", TracksChanged(reason=reason, track_id=track.id))
                await hub.broadcast("job.completed", JobCompleted(job_id=job.id, track_id=track.id, job=job))
                return
            await asyncio.sleep(state.step_sec)
    except asyncio.CancelledError:
        job.status, job.updated_at = JobStatus.CANCELLED, _now()
        job.error = ErrorInfo(code=ErrorCode.CANCELLED, message="Cancelled.", stage=job.stage)
        await hub.broadcast("job.updated", JobUpdated(job=job))


async def _fail(state: MockState, job: Job, error: ErrorInfo) -> None:
    job.status, job.error, job.updated_at = JobStatus.FAILED, error, _now()
    await state.hub.broadcast("job.failed", JobFailed(job_id=job.id, error=error, job=job))


async def _worker(state: MockState) -> None:
    """One job at a time, like the real server."""
    while True:
        job_id, request = await state.pending.get()
        job = state.jobs.get(job_id)
        if job is None or job.status is not JobStatus.QUEUED:
            continue
        state.current_job_id = job_id
        state.current = asyncio.create_task(_run_job(state, job, request))
        await asyncio.wait([state.current])
        state.current = state.current_job_id = None


def create_app(*, step_sec: float = 0.25, join_url: str = "http://localhost:5174/?t=dev") -> FastAPI:
    state = MockState(step_sec=step_sec, join_url=join_url)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        worker = asyncio.create_task(_worker(state))
        try:
            yield
        finally:
            worker.cancel()
            if state.current is not None:
                state.current.cancel()
            shutil.rmtree(state.data_dir, ignore_errors=True)

    app = FastAPI(title="Karaoke mock hub", lifespan=lifespan)
    app.state.mock = state
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

    @app.exception_handler(ApiException)
    async def _api_error(_: Request, exc: ApiException) -> JSONResponse:
        body = ApiError(error=ErrorInfo(code=exc.code, message=exc.message))
        return JSONResponse(body.to_json_dict(), status_code=exc.status)

    def _parse(model: Any, data: Any) -> Any:
        try:
            return model.model_validate(data)
        except ValidationError as exc:
            first = exc.errors()[0]
            where = ".".join(str(p) for p in first["loc"])
            raise ApiException(422, ErrorCode.VALIDATION_ERROR, f"{where}: {first['msg']}") from None

    def _enqueue(request: JobRequest, pipeline_request: PipelineRequest) -> Job:
        now = _now()
        job = Job(id=new_job_id(), status=JobStatus.QUEUED, request=request, created_at=now, updated_at=now)
        state.jobs[job.id] = job
        state.pending.put_nowait((job.id, pipeline_request))
        return job

    # ------------------------------------------------------------------ uploads and jobs

    @app.post("/api/uploads")
    async def upload(file: UploadFile = File(...)) -> JSONResponse:
        data = await file.read()
        upload_id = new_upload_id()
        state.uploads[upload_id] = file.filename or "upload"
        body = UploadResponse(upload_id=upload_id, filename=file.filename or "upload", size_bytes=len(data))
        return JSONResponse(body.to_json_dict())

    @app.post("/api/jobs")
    async def create_job(request: Request) -> JSONResponse:
        job_request: JobRequest = _parse(JobRequest, await request.json())
        upload_path = None
        if job_request.source.kind == "upload":
            name = state.uploads.get(job_request.source.upload_id)
            if name is None:
                raise ApiException(404, ErrorCode.NOT_FOUND, "no such upload")
            upload_path = str(state.data_dir / name)
        pipeline_request = PipelineRequest(
            track_id=new_track_id(), job=job_request, upload_path=upload_path,
            models_dir=str(state.data_dir / "models"), max_duration_sec=state.settings.max_duration_sec,
        )
        job = _enqueue(job_request, pipeline_request)
        await state.hub.broadcast("job.updated", JobUpdated(job=job))
        return JSONResponse(CreateJobResponse(job=job).to_json_dict(), status_code=202)

    @app.get("/api/jobs")
    async def list_jobs() -> JSONResponse:
        jobs = sorted(state.jobs.values(), key=lambda j: j.created_at, reverse=True)
        return JSONResponse(JobList(jobs=jobs).to_json_dict())

    @app.get("/api/jobs/{job_id}")
    async def get_job(job_id: str) -> JSONResponse:
        return JSONResponse(state.job(job_id).to_json_dict())

    @app.delete("/api/jobs/{job_id}")
    async def cancel_job(job_id: str) -> JSONResponse:
        job = state.job(job_id)
        if job.status is JobStatus.QUEUED:
            job.status, job.updated_at = JobStatus.CANCELLED, _now()
            job.error = ErrorInfo(code=ErrorCode.CANCELLED, message="Cancelled.")
            await state.hub.broadcast("job.updated", JobUpdated(job=job))
        elif job.status is JobStatus.RUNNING and state.current_job_id == job_id and state.current is not None:
            state.current.cancel()
            await asyncio.wait([state.current])
        return JSONResponse(job.to_json_dict())

    @app.post("/api/jobs/{job_id}/retry")
    async def retry_job(job_id: str) -> JSONResponse:
        old = state.job(job_id)
        if old.status not in (JobStatus.FAILED, JobStatus.CANCELLED):
            raise ApiException(409, ErrorCode.CONFLICT, "only failed or cancelled jobs can be retried")
        pipeline_request = PipelineRequest(track_id=new_track_id(), job=old.request, models_dir=str(state.data_dir / "models"))
        job = _enqueue(old.request, pipeline_request)
        await state.hub.broadcast("job.updated", JobUpdated(job=job))
        return JSONResponse(CreateJobResponse(job=job).to_json_dict(), status_code=202)

    # ------------------------------------------------------------------ tracks and media

    @app.get("/api/tracks")
    async def list_tracks() -> JSONResponse:
        tracks = sorted(state.tracks.values(), key=lambda t: t.created_at, reverse=True)
        return JSONResponse(TrackList(tracks=[TrackSummary.from_track(t) for t in tracks]).to_json_dict())

    @app.get("/api/tracks/{track_id}")
    async def get_track(track_id: str) -> JSONResponse:
        return JSONResponse(state.track(track_id).to_json_dict())

    @app.put("/api/tracks/{track_id}/lyrics")
    async def put_lyrics(track_id: str, request: Request) -> JSONResponse:
        track = state.track(track_id)
        update: LyricsUpdate = _parse(LyricsUpdate, await request.json())
        if update.base_revision != track.lyrics.revision:
            raise ApiException(409, ErrorCode.CONFLICT, "the lyrics changed since you loaded them")
        track.lyrics.lines, track.lyrics.offset_ms = update.lines, update.offset_ms
        track.lyrics.revision += 1
        await state.hub.broadcast("tracks.changed", TracksChanged(reason="updated", track_id=track_id))
        return JSONResponse(track.to_json_dict())

    @app.post("/api/tracks/{track_id}/realign")
    async def realign(track_id: str, request: Request) -> JSONResponse:
        track = state.track(track_id)
        body: RealignRequest = _parse(RealignRequest, await request.json())
        job_request = JobRequest(
            source={"kind": "youtube", "url": track.source.url or "https://example.invalid/realign"},
            lyrics_text=body.lyrics_text, language=body.language, synced_lines=body.synced_lines,
        )
        pipeline_request = PipelineRequest(
            track_id=track_id, job=job_request, models_dir=str(state.data_dir / "models"),
            only_stages=[Stage.LYRICS, Stage.FINALIZE],
        )
        job = _enqueue(job_request, pipeline_request)
        job.track_id = track_id
        await state.hub.broadcast("job.updated", JobUpdated(job=job))
        return JSONResponse(CreateJobResponse(job=job).to_json_dict(), status_code=202)

    @app.delete("/api/tracks/{track_id}")
    async def delete_track(track_id: str) -> JSONResponse:
        state.track(track_id)
        del state.tracks[track_id]
        state.track_dirs.pop(track_id, None)
        await state.hub.remove_track_from_queue(track_id)
        await state.hub.broadcast("tracks.changed", TracksChanged(reason="deleted", track_id=track_id))
        return JSONResponse({})

    @app.get("/media/{track_id}/{path:path}")
    async def media(track_id: str, path: str) -> FileResponse:
        state.track(track_id)
        root = state.track_dirs[track_id].resolve()
        target = (root / path).resolve()
        if not target.is_relative_to(root) or not target.is_file():
            raise ApiException(404, ErrorCode.NOT_FOUND, "no such file")
        return FileResponse(target)

    # ------------------------------------------------------------------ session, settings, health

    @app.get("/api/session")
    async def session() -> JSONResponse:
        setup_url = "http://localhost:8080/setup"
        body = SessionInfo(
            join_url=state.join_url, setup_url=setup_url, join_qr_svg=_qr(state.join_url), setup_qr_svg=_qr(setup_url),
            lan_ip="127.0.0.1", port=8787, setup_port=8080, token="dev",
        )
        return JSONResponse(body.to_json_dict())

    @app.get("/api/settings")
    async def get_settings() -> JSONResponse:
        return JSONResponse(state.settings.to_json_dict())

    @app.put("/api/settings")
    async def put_settings(request: Request) -> JSONResponse:
        state.settings = _parse(Settings, await request.json())
        return JSONResponse(state.settings.to_json_dict())

    @app.get("/api/health")
    async def health() -> JSONResponse:
        body = Health(
            status="ok", server_version="mock", disk_free_gb=100.0,
            gpu=GpuInfo(name="Fake GPU", vram_total_mb=6144, vram_free_mb=5200),
            pipeline=PipelineHealth(ok=True, detail="fake pipeline"),
        )
        return JSONResponse(body.to_json_dict())

    # ------------------------------------------------------------------ websocket

    @app.websocket("/ws")
    async def ws(websocket: WebSocket) -> None:
        params = websocket.query_params
        await websocket.accept()
        try:
            role = Role(params.get("role", "phone"))
        except ValueError:
            await websocket.close(code=4400, reason="role must be host or phone")
            return
        client_host = websocket.client.host if websocket.client else ""
        conn = await state.hub.join(
            role=role, send=websocket.send_json, close=websocket.close,
            name=params.get("name"), client_id=params.get("clientId"),
            is_loopback=client_host in ("127.0.0.1", "::1", "localhost", "testclient"),
        )
        try:
            while True:
                text = await websocket.receive_text()
                try:
                    data = json.loads(text)
                except json.JSONDecodeError:
                    await state.hub.send_error(conn, ErrorCode.BAD_REQUEST, "message is not valid JSON")
                    continue
                await state.hub.receive(conn, data)
        except WebSocketDisconnect:
            pass
        except RuntimeError:
            pass  # socket closed by the hub (replaced by a newer connection)
        finally:
            await state.hub.leave(conn)

    return app


def _qr(text: str) -> str:
    try:
        import segno
    except ImportError:  # pragma: no cover - optional
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#ccc"/></svg>'
    # Standalone SVG (xmlns + viewBox) so a page can inline it or use it as an image source.
    buffer = io.BytesIO()
    segno.make(text, error="m").save(buffer, kind="svg", scale=4, border=2, xmldecl=False, svgns=True, omitsize=True)
    return buffer.getvalue().decode("utf-8")


def main(argv: list[str] | None = None) -> None:
    import uvicorn

    parser = argparse.ArgumentParser(prog="karaoke_contracts.mock_hub")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--step", type=float, default=0.25, help="seconds between fake pipeline events")
    parser.add_argument("--join-url", default="http://localhost:5174/?t=dev", help="URL encoded in the join QR code")
    args = parser.parse_args(argv)
    uvicorn.run(create_app(step_sec=args.step, join_url=args.join_url), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
