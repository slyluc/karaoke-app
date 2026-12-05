"""Application factory.

    app = create_app()            # configuration from KARAOKE_* environment variables
    app = create_app(Config(...)) # explicit configuration (tests)

The same app object is served by both listeners (HTTPS and plain HTTP); the access
middleware tells them apart by the scheme of each request.
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI, WebSocket
from karaoke_contracts.hub import Hub
from starlette.middleware.cors import CORSMiddleware

from . import __version__, api, pages, static
from .access import AccessMiddleware
from .config import Config
from .db import Database
from .errors import install_error_handlers
from .jobs import JobRunner
from .library import Library
from .pipeline_cmd import PipelineDoctor
from .realtime import Realtime
from .state import ServerState
from .uploads import UploadStore

log = logging.getLogger("karaoke.server")


async def start_state(state: ServerState) -> None:
    """Open the data directory and start the background parts. Runs inside the event loop."""
    config = state.config
    config.ensure_directories()
    state.db = Database(config.db_path)
    state.settings = state.db.load_settings()

    state.library = Library(config.library_dir)
    state.library.scan()
    state.uploads = UploadStore(config.uploads_dir, max_bytes=config.max_upload_mb * 1024 * 1024)

    # The song queue survives restarts; entries for songs that have gone are dropped.
    stored_queue = state.db.load_queue()
    queue = [item for item in stored_queue if item.track_id in state.library]
    if len(queue) != len(stored_queue):
        state.db.save_queue(queue)
    state.hub = Hub(
        max_mics=config.max_mics,
        lan_ip=state.lan_ip(),
        track_lookup=state.library.lookup,
        queue=queue,
        on_queue_changed=state.db.save_queue,
    )

    state.realtime = Realtime(state.hub, max_pending=config.ws_max_pending)

    state.jobs = JobRunner(
        config=config,
        db=state.db,
        library=state.library,
        uploads=state.uploads,
        hub=state.hub,
        settings=lambda: state.settings,
    )
    await state.jobs.start()

    state.doctor = PipelineDoctor(config, busy=state.jobs.is_running)
    state.doctor.refresh_if_stale()


async def stop_state(state: ServerState) -> None:
    """Close sockets, kill the pipeline, close the database. Safe to call twice."""
    if state.stopped:
        return
    state.stopped = True
    if state.realtime is not None:
        await state.realtime.close_all()
    if state.jobs is not None:
        await state.jobs.stop()
    if state.doctor is not None:
        await state.doctor.stop()
    if state.db is not None:
        state.db.close()


def create_app(config: Config | None = None) -> FastAPI:
    config = config or Config.from_env()
    state = ServerState(config)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        await start_state(state)
        try:
            yield
        finally:
            await stop_state(state)

    app = FastAPI(
        title="Karaoke server",
        version=__version__,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.karaoke = state
    install_error_handlers(app)
    app.include_router(api.router)
    app.include_router(pages.router)

    @app.websocket("/ws")
    async def ws(websocket: WebSocket) -> None:
        await state.realtime.handle(websocket)

    # Last: the frontends end in a catch-all route.
    app.include_router(static.create_router(config))

    app.add_middleware(AccessMiddleware, control=state.access)
    if config.cors_origins:  # added last = outermost, so preflight requests are answered first
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(config.cors_origins),
            allow_methods=["*"],
            allow_headers=["*"],
        )
    return app
