"""REST API (``contracts/README.md`` section 3). Bodies are the contract models."""
from __future__ import annotations

import asyncio
import secrets

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from karaoke_contracts import (
    CreateJobResponse,
    ErrorCode,
    JobList,
    JobRequest,
    LyricsUpdate,
    Model,
    RealignRequest,
    Settings,
    Track,
    TrackList,
    TrackSummary,
)
from karaoke_contracts.ws import TracksChanged
from starlette.datastructures import UploadFile

from .access import require_local, access_of, new_room_token
from .errors import ApiException, conflict, not_found, parse_model, read_json
from .library import StaleRevision, TrackProblems, humanize_problem, is_track_id
from .compat import ensure_compat
from .media import file_response, resolve_media_path
from .state import ServerState

router = APIRouter()

BUSY_TRACK = "This song is being processed right now. Wait until that has finished, then try again."


def state_of(request: Request) -> ServerState:
    return request.app.state.karaoke


def reply(model: Model, status: int = 200) -> JSONResponse:
    return JSONResponse(model.to_json_dict(), status_code=status)


def find_track(state: ServerState, track_id: str) -> Track:
    track = state.library.get(track_id) if is_track_id(track_id) else None
    if track is None:
        raise not_found("That song is not in the library. It may have been deleted.")
    return track


def ensure_not_busy(state: ServerState, track_id: str) -> None:
    if state.jobs is not None and state.jobs.active_on_track(track_id) is not None:
        raise conflict(BUSY_TRACK)


# --------------------------------------------------------------------------- health and settings


@router.get("/api/health")
async def get_health(request: Request) -> JSONResponse:
    return reply(state_of(request).health())


@router.get("/api/settings")
async def get_settings(request: Request) -> JSONResponse:
    return reply(state_of(request).settings)


@router.put("/api/settings")
async def put_settings(request: Request) -> JSONResponse:
    require_local(request)
    state = state_of(request)
    settings = parse_model(Settings, await read_json(request))
    return reply(state.save_settings(settings))


@router.get("/api/session")
async def get_session(request: Request) -> JSONResponse:
    if not access_of(request).tv:
        require_local(request)
    return reply(state_of(request).session_info())


def tv_info(state: ServerState) -> dict:
    token = state.access.tv_token
    host = state._url_host(state.lan_ip())
    return {
        "enabled": token is not None,
        "url": f"http://{host}:{state.config.http_port}/" if token else None,
        "code": state.access.tv_code,
        "secureUrl": f"https://{host}:{state.config.https_port}/tv" if token else None,
    }


@router.get("/api/tv")
async def get_tv(request: Request) -> JSONResponse:
    require_local(request)
    return JSONResponse(tv_info(state_of(request)))


@router.put("/api/tv")
async def put_tv(request: Request) -> JSONResponse:
    require_local(request)
    body = await read_json(request)
    if not isinstance(body, dict) or type(body.get("enabled")) is not bool:
        raise ApiException(422, ErrorCode.VALIDATION_ERROR, "enabled must be a boolean")
    state = state_of(request)
    if body["enabled"]:
        if state.access.tv_token is None:
            state.access.tv_token = new_room_token()
            state.access.tv_code = f"{secrets.randbelow(1000000):06d}"
            state.access.tv_attempts.clear()
    else:
        state.access.tv_token = None
        state.access.tv_code = None
        state.access.tv_attempts.clear()
        host = state.hub.host
        if host is not None and not host.is_loopback:
            await state.hub.send_error(host, ErrorCode.FORBIDDEN, "TV access was turned off on the PC.")
            await state.hub.leave(host)
            if host.close:
                await host.close(4403, "TV access was turned off on the PC.")
    return JSONResponse(tv_info(state))


# --------------------------------------------------------------------------- uploads


@router.post("/api/uploads")
async def post_upload(request: Request) -> JSONResponse:
    state = state_of(request)
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > state.uploads.max_bytes + 1024 * 1024:
        raise state.uploads.too_large()
    form = await request.form(max_files=1, max_fields=10)
    try:
        upload = form.get("file")
        if not isinstance(upload, UploadFile):
            raise ApiException(
                422,
                ErrorCode.VALIDATION_ERROR,
                "file: no file was sent. Choose an audio file and try again.",
                details={"errors": [{"field": "file", "problem": "Field required (multipart form field 'file')"}]},
            )
        return reply(await state.uploads.save(upload))
    finally:
        await form.close()


# --------------------------------------------------------------------------- jobs


@router.post("/api/jobs")
async def create_job(request: Request) -> JSONResponse:
    state = state_of(request)
    job_request = parse_model(JobRequest, await read_json(request))
    status, body = await state.jobs.submit(job_request)
    return reply(body, status)


@router.get("/api/jobs")
async def list_jobs(request: Request) -> JSONResponse:
    return reply(JobList(jobs=state_of(request).jobs.list_jobs()))


@router.get("/api/jobs/{job_id}")
async def get_job(job_id: str, request: Request) -> JSONResponse:
    record = state_of(request).jobs.get(job_id)
    if record is None:
        raise not_found("That job does not exist any more.")
    return reply(record.job)


@router.delete("/api/jobs/{job_id}")
async def cancel_job(job_id: str, request: Request) -> JSONResponse:
    return reply(await state_of(request).jobs.cancel(job_id))


@router.post("/api/jobs/{job_id}/retry")
async def retry_job(job_id: str, request: Request) -> JSONResponse:
    job = await state_of(request).jobs.retry(job_id)
    return reply(CreateJobResponse(job=job), 202)


@router.post("/api/tracks/{track_id}/realign")
async def realign_track(track_id: str, request: Request) -> JSONResponse:
    state = state_of(request)
    find_track(state, track_id)
    body = parse_model(RealignRequest, await read_json(request))
    job = await state.jobs.submit_realign(find_track(state, track_id), body)
    return reply(CreateJobResponse(job=job), 202)


# --------------------------------------------------------------------------- tracks


@router.get("/api/tracks")
async def list_tracks(request: Request) -> JSONResponse:
    tracks = state_of(request).library.all()
    return reply(TrackList(tracks=[TrackSummary.from_track(track) for track in tracks]))


@router.get("/api/tracks/{track_id}")
async def get_track(track_id: str, request: Request) -> JSONResponse:
    return reply(find_track(state_of(request), track_id))


@router.put("/api/tracks/{track_id}/lyrics")
async def put_lyrics(track_id: str, request: Request) -> JSONResponse:
    state = state_of(request)
    find_track(state, track_id)
    update = parse_model(LyricsUpdate, await read_json(request))
    find_track(state, track_id)  # it may have been deleted while the body arrived
    ensure_not_busy(state, track_id)
    try:
        edited = state.library.update_lyrics(track_id, update)
    except StaleRevision as exc:
        raise conflict(
            "The lyrics were changed somewhere else since you opened them. Reload the song and make your changes again.",
            currentRevision=exc.current,
        ) from None
    except TrackProblems as exc:
        raise ApiException(
            422,
            ErrorCode.VALIDATION_ERROR,
            f"The lyrics could not be saved. {humanize_problem(exc.problems[0])}",
            details={"problems": exc.problems},
        ) from None
    await state.hub.broadcast("tracks.changed", TracksChanged(reason="updated", track_id=track_id))
    return reply(edited)


@router.delete("/api/tracks/{track_id}")
async def delete_track(track_id: str, request: Request) -> JSONResponse:
    require_local(request)
    state = state_of(request)
    find_track(state, track_id)
    ensure_not_busy(state, track_id)
    state.library.forget(track_id)
    await state.hub.remove_track_from_queue(track_id)
    await asyncio.to_thread(state.library.delete_files, track_id)
    await state.hub.broadcast("tracks.changed", TracksChanged(reason="deleted", track_id=track_id))
    return JSONResponse({})


# --------------------------------------------------------------------------- media


@router.api_route("/media/{track_id}/{path:path}", methods=["GET", "HEAD"])
async def get_media(track_id: str, path: str, request: Request) -> Response:
    state = state_of(request)
    find_track(state, track_id)
    source = resolve_media_path(state.library.track_dir(track_id), path)
    fmt = request.query_params.get("format")
    if fmt:
        # A browser that cannot decode FLAC (smart TVs) asks for a converted copy.
        try:
            channels = int(request.query_params.get("channels", "2"))
        except ValueError:
            channels = 0
        source = await ensure_compat(source, fmt, channels)
    return file_response(request, source)
