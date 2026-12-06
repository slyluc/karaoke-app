"""The job runner: one pipeline process at a time, strictly one job after another.

    <pipeline command> run --request "<track dir>/request.json" --workdir "<track dir>"

stdout carries NDJSON events (``parse_pipeline_event``), stderr is log text. The runner
turns events into ``job.*`` broadcasts, kills the whole process tree on cancel or when
the pipeline goes silent, and adds the finished track to the library.
"""
from __future__ import annotations

import asyncio
import logging
import shutil
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import IO, Any, AsyncIterator, Callable

from karaoke_contracts import (
    CreateJobResponse,
    ErrorCode,
    ErrorInfo,
    EvDone,
    EvError,
    EvProgress,
    EvStageDone,
    EvStageStart,
    EvWarning,
    Job,
    JobOptions,
    JobRequest,
    JobStatus,
    PipelineRequest,
    RealignRequest,
    Settings,
    Stage,
    Track,
    UploadSource,
    YoutubeSource,
    new_job_id,
    new_track_id,
    parse_pipeline_event,
)
from karaoke_contracts.hub import Hub
from karaoke_contracts.ws import JobCompleted, JobFailed, JobProgress, JobUpdated, TracksChanged
from pydantic import ValidationError

from .config import Config
from .db import Database, JobRecord
from .errors import ApiException, bad_request, conflict, not_found
from .library import MANIFEST, REQUEST_FILE, WORK_DIR, Library, TrackProblems, atomic_write_text, is_track_id, remove_tree
from .pipeline_cmd import creation_flags, pipeline_environment
from .proctree import ProcessGroup
from .uploads import UploadStore
from .youtube import extract_video_id, is_web_url, normalize_url

log = logging.getLogger("karaoke.jobs")

ACTIVE = (JobStatus.QUEUED, JobStatus.RUNNING)
RETRYABLE = (JobStatus.FAILED, JobStatus.CANCELLED)
REALIGN_STAGES = [Stage.LYRICS, Stage.FINALIZE]
PLACEHOLDER_UPLOAD_ID = "upl_realign00000"  # source of a re-align request for a track whose upload is long gone

LOG_TAIL_LINES = 50
MAX_LOG_LINE = 2000
MAX_TERMINAL_JOBS = 200
MAX_LOG_FILES = 100
PROGRESS_BROADCAST_GAP_SEC = 0.1
PROGRESS_PERSIST_GAP_SEC = 1.0
KILL_WAIT_SEC = 20.0

MSG_HOLD = "Waiting for the song that is playing to finish."
MSG_CANCELLED = "Cancelled."
MSG_RESTARTED = (
    "The karaoke app was restarted while this song was being processed. "
    "Press retry to continue where it stopped."
)
MSG_CRASH = "Something went wrong while processing this song. You can try again."
MSG_HUNG = "Processing stopped responding, so it was stopped. You can try again."
MSG_SPAWN = "The song-processing tools could not be started. Check that the app is fully installed."
MSG_BAD_RESULT = "The song was processed, but the result could not be used. You can try again."
MSG_BUSY = "This song is being processed right now. Wait until that has finished, then try again."


def _now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class _Run:
    """The job that is running right now."""

    record: JobRecord
    cancel_requested: bool = False
    process: asyncio.subprocess.Process | None = None
    group: ProcessGroup | None = None
    finished: asyncio.Event = field(default_factory=asyncio.Event)
    index: int = 1
    count: int = 1
    stage_progress: float = 0.0
    terminal: EvDone | EvError | None = None
    terminal_at: float | None = None
    last_output: float = field(default_factory=time.monotonic)
    last_broadcast: float = 0.0
    last_persist: float = 0.0
    tail: deque[str] = field(default_factory=lambda: deque(maxlen=LOG_TAIL_LINES))
    log_file: IO[str] | None = None
    killed_because: str | None = None  # "idle" or "exit_grace"

    def log_line(self, source: str, text: str) -> None:
        text = text[:MAX_LOG_LINE]
        self.tail.append(text if source == "stderr" else f"[{source}] {text}")
        if self.log_file is not None:
            try:
                self.log_file.write(f"{source}: {text}\n")
            except OSError:
                self.log_file = None


class JobRunner:
    def __init__(
        self,
        *,
        config: Config,
        db: Database,
        library: Library,
        uploads: UploadStore,
        hub: Hub,
        settings: Callable[[], Settings],
        disk_free_bytes: Callable[[], int] | None = None,
    ) -> None:
        self._config = config
        self._db = db
        self._library = library
        self._uploads = uploads
        self._hub = hub
        self._settings = settings
        self._disk_free_bytes = disk_free_bytes or (lambda: shutil.disk_usage(config.data_dir).free)
        self._records: dict[str, JobRecord] = {}
        self._wake = asyncio.Event()
        self._worker: asyncio.Task[None] | None = None
        self._current: _Run | None = None

    # ------------------------------------------------------------------ lifecycle

    async def start(self) -> None:
        """Load stored jobs, repair what a previous run left behind, and start the worker."""
        for record in self._db.load_jobs():
            if record.job.status is JobStatus.RUNNING:
                # The process died with the old server. Finished stages are reused on retry.
                record.job.status = JobStatus.FAILED
                record.job.error = ErrorInfo(
                    code=ErrorCode.INTERNAL, message=MSG_RESTARTED, stage=record.job.stage, retryable=True
                )
                record.job.updated_at = _now()
                self._db.update_job(record)
                log.info("job %s was running when the server stopped: marked failed, retryable", record.job.id)
            elif record.job.status is JobStatus.QUEUED:
                record.job.message = None
            self._records[record.job.id] = record

        self._prune_history()
        keep_dirs, keep_uploads = self._storage_in_use()
        await asyncio.to_thread(self._cleanup_storage, keep_dirs, keep_uploads)
        self._worker = asyncio.get_running_loop().create_task(self._worker_loop(), name="job-worker")

    async def stop(self) -> None:
        """Stop the worker and kill the pipeline. A running job stays "running" in the database,
        so the next start reports it as interrupted and retryable."""
        worker, self._worker = self._worker, None
        if worker is not None:
            worker.cancel()
            try:
                await worker
            except (asyncio.CancelledError, Exception):
                pass

    def wake(self) -> None:
        self._wake.set()

    # ------------------------------------------------------------------ queries

    def get(self, job_id: str) -> JobRecord | None:
        return self._records.get(job_id)

    def list_jobs(self) -> list[Job]:
        """Newest first."""
        records = sorted(self._records.values(), key=lambda r: (r.job.created_at, r.seq), reverse=True)
        return [record.job for record in records]

    def active_on_track(self, track_id: str) -> JobRecord | None:
        for record in self._records.values():
            if record.target_track_id == track_id and record.job.status in ACTIVE:
                return record
        return None

    def is_running(self) -> bool:
        return self._current is not None

    # ------------------------------------------------------------------ commands

    async def submit(self, request: JobRequest) -> tuple[int, CreateJobResponse]:
        """``POST /api/jobs``: returns the HTTP status and body."""
        video_id = upload_id = upload_path = None
        if isinstance(request.source, YoutubeSource):
            url = normalize_url(request.source.url)
            if not is_web_url(url):
                raise bad_request(
                    "That does not look like a web link. Paste the full address of the video, starting with https://"
                )
            if url != request.source.url:
                request = request.model_copy(update={"source": YoutubeSource(url=url)})
            video_id = extract_video_id(url)
            if video_id:
                existing = self._library.find_by_video_id(video_id)
                if existing is not None:
                    return 200, CreateJobResponse(existing_track_id=existing.id)
                for record in self._records.values():
                    if record.kind == "create" and record.video_id == video_id and record.job.status in ACTIVE:
                        return 202, CreateJobResponse(job=record.job)
        else:
            upload_id = request.source.upload_id
            path = self._uploads.path_of(upload_id)
            if path is None:
                raise not_found("That uploaded file is no longer available. Please upload it again.")
            upload_path = str(path)
            for record in self._records.values():
                if record.kind == "create" and record.upload_id == upload_id and record.job.status in ACTIVE:
                    return 202, CreateJobResponse(job=record.job)

        record = JobRecord(
            job=self._new_job(request),
            kind="create",
            target_track_id=self._new_track_id(),
            video_id=video_id,
            upload_id=upload_id,
            upload_path=upload_path,
        )
        await self._enqueue(record)
        return 202, CreateJobResponse(job=record.job)

    async def submit_realign(self, track: Track, body: RealignRequest) -> Job:
        """``POST /api/tracks/{id}/realign``: run only the lyrics stages on an existing track."""
        if not body.lyrics_text.strip():
            raise ApiException(
                422,
                ErrorCode.VALIDATION_ERROR,
                "lyricsText: paste the lyrics first, one line per sung line.",
                details={"errors": [{"field": "lyricsText", "problem": "must not be empty"}]},
            )
        if self.active_on_track(track.id) is not None:
            raise conflict(MSG_BUSY)

        # The pipeline needs a source in the request, although re-align never downloads again.
        original = next(
            (
                r
                for r in reversed(list(self._records.values()))
                if r.kind == "create" and r.job.track_id == track.id and r.job.status is JobStatus.COMPLETED
            ),
            None,
        )
        options = original.job.request.options if original is not None else JobOptions()
        if track.source.kind == "youtube" and track.source.url:
            source: Any = YoutubeSource(url=track.source.url)
        elif original is not None:
            source = original.job.request.source
        else:
            source = UploadSource(upload_id=PLACEHOLDER_UPLOAD_ID)
        request = JobRequest(
            source=source,
            lyrics_text=body.lyrics_text,
            synced_lines=body.synced_lines,
            language=body.language or track.language,
            title=track.title,
            artist=track.artist,
            options=options,
        )
        job = self._new_job(request)
        job.track_id = track.id
        record = JobRecord(job=job, kind="realign", target_track_id=track.id, only_stages=[s.value for s in REALIGN_STAGES])
        await self._enqueue(record)
        return record.job

    async def retry(self, job_id: str) -> Job:
        """``POST /api/jobs/{id}/retry``: a new job on the same track directory, so finished stages are reused."""
        old = self._records.get(job_id)
        if old is None:
            raise not_found("That job does not exist any more.")
        if old.job.status not in RETRYABLE:
            raise conflict("Only a job that failed or was cancelled can be tried again.")
        active = self.active_on_track(old.target_track_id)
        if active is not None:
            return active.job  # already being retried (a double click, or another phone)
        if old.kind == "create":
            already = self._library.get(old.target_track_id) or (
                self._library.find_by_video_id(old.video_id) if old.video_id else None
            )
            if already is not None:
                raise conflict("That song has already been processed and is in the library.", trackId=already.id)
        elif old.target_track_id not in self._library:
            raise conflict("That song is no longer in the library.")

        job = self._new_job(old.job.request)
        job.track_id = old.job.track_id if old.kind == "realign" else None
        record = JobRecord(
            job=job,
            kind=old.kind,
            target_track_id=old.target_track_id,
            video_id=old.video_id,
            upload_id=old.upload_id,
            upload_path=old.upload_path,
            only_stages=old.only_stages,
            retry_of=old.job.id,
        )
        await self._enqueue(record)
        return record.job

    async def cancel(self, job_id: str) -> Job:
        """``DELETE /api/jobs/{id}``: cancel a queued or running job. Finished jobs are returned as they are."""
        record = self._records.get(job_id)
        if record is None:
            raise not_found("That job does not exist any more.")
        job = record.job
        run = self._current
        if run is not None and run.record is record and job.status in ACTIVE:
            # Being started or running: stop the process tree and wait for the runner to finish up.
            run.cancel_requested = True
            if run.group is not None:
                await asyncio.to_thread(run.group.kill)
            try:
                await asyncio.wait_for(run.finished.wait(), timeout=KILL_WAIT_SEC)
            except asyncio.TimeoutError:
                log.error("job %s did not stop within %s s of being cancelled", job.id, KILL_WAIT_SEC)
        elif job.status is JobStatus.QUEUED:
            await self._mark_cancelled(record)
        return job

    # ------------------------------------------------------------------ bookkeeping

    def _new_job(self, request: JobRequest) -> Job:
        now = _now()
        return Job(id=new_job_id(), status=JobStatus.QUEUED, request=request, created_at=now, updated_at=now)

    def _new_track_id(self) -> str:
        while True:
            track_id = new_track_id()
            if track_id not in self._library and not self._library.track_dir(track_id).exists():
                return track_id

    async def _enqueue(self, record: JobRecord) -> None:
        self._db.insert_job(record)
        self._records[record.job.id] = record
        log.info("job %s queued (%s, track %s)", record.job.id, record.kind, record.target_track_id)
        await self._hub.broadcast("job.updated", JobUpdated(job=record.job))
        self.wake()

    def _save(self, record: JobRecord) -> None:
        record.job.updated_at = _now()
        self._db.update_job(record)

    async def _mark_cancelled(self, record: JobRecord) -> None:
        job = record.job
        job.status = JobStatus.CANCELLED
        job.error = ErrorInfo(code=ErrorCode.CANCELLED, message=MSG_CANCELLED, stage=job.stage)
        job.message = None
        self._save(record)
        log.info("job %s cancelled", job.id)
        await self._hub.broadcast("job.updated", JobUpdated(job=job))

    async def _fail(self, record: JobRecord, error: ErrorInfo) -> None:
        job = record.job
        job.status, job.error = JobStatus.FAILED, error
        self._save(record)
        log.warning("job %s failed: %s (%s)", job.id, error.code.value, error.message)
        await self._hub.broadcast("job.failed", JobFailed(job_id=job.id, error=error, job=job))

    def _prune_history(self) -> None:
        finished = [r for r in self._records.values() if r.job.status not in ACTIVE]
        excess = sorted(finished, key=lambda r: r.seq)[: max(0, len(finished) - MAX_TERMINAL_JOBS)]
        if excess:
            self._db.delete_jobs([r.job.id for r in excess])
            for record in excess:
                del self._records[record.job.id]

    def _storage_in_use(self) -> tuple[set[str], set[str]]:
        """Track directories and uploads that a job may still need."""
        retention = self._config.work_retention_days * 86400
        now = _now()
        dirs: set[str] = set()
        uploads: set[str] = set()
        for record in self._records.values():
            status = record.job.status
            recent = (now - record.job.updated_at).total_seconds() < retention
            if status in ACTIVE or (status in RETRYABLE and recent):
                dirs.add(record.target_track_id)
                if record.upload_id:
                    uploads.add(record.upload_id)
        return dirs, uploads

    def _cleanup_storage(self, keep_dirs: set[str], keep_uploads: set[str]) -> None:
        """Remove what no job will come back to: old unfinished track folders, uploads and logs."""
        config = self._config
        removed = 0
        if config.library_dir.is_dir():
            for entry in config.library_dir.iterdir():
                if not entry.is_dir() or not is_track_id(entry.name) or entry.name in keep_dirs:
                    continue
                if (entry / MANIFEST).exists():
                    continue  # a track (valid or not): never touched here
                if remove_tree(entry):
                    removed += 1
        removed_uploads = self._uploads.cleanup(older_than_sec=config.work_retention_days * 86400, keep=keep_uploads)
        if config.logs_dir.is_dir():
            logs = sorted(config.logs_dir.glob("job_*.log"), key=lambda p: p.stat().st_mtime, reverse=True)
            for old in logs[MAX_LOG_FILES:]:
                try:
                    old.unlink()
                except OSError:
                    pass
        if removed or removed_uploads:
            log.info("clean-up: removed %d unfinished track folder(s) and %d old upload(s)", removed, removed_uploads)

    # ------------------------------------------------------------------ worker

    def _next_queued(self) -> JobRecord | None:
        queued = [r for r in self._records.values() if r.job.status is JobStatus.QUEUED]
        return min(queued, key=lambda r: r.seq) if queued else None

    def _must_hold(self) -> bool:
        """Setting "hold processing during playback": do not *start* a job while a song plays."""
        if not self._settings().hold_processing_during_playback or self._hub.host is None:
            return False
        playback = self._hub.cached("playback.state") or {}
        return playback.get("status") == "playing"

    async def _worker_loop(self) -> None:
        while True:
            self._wake.clear()
            record = self._next_queued()
            if record is None:
                await self._wake.wait()
                continue
            if self._must_hold():
                if record.job.message != MSG_HOLD:
                    record.job.message = MSG_HOLD
                    self._save(record)
                    await self._hub.broadcast("job.updated", JobUpdated(job=record.job))
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=self._config.hold_poll_sec)
                except asyncio.TimeoutError:
                    pass
                continue
            try:
                await self._run_job(record)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # the worker must survive anything
                log.exception("job %s: unexpected error in the runner", record.job.id)
                if record.job.status in ACTIVE:
                    await self._fail(
                        record,
                        ErrorInfo(
                            code=ErrorCode.INTERNAL,
                            message=MSG_CRASH,
                            stage=record.job.stage,
                            retryable=True,
                            details={"type": type(exc).__name__, "detail": str(exc)[:500]},
                        ),
                    )

    async def _run_job(self, record: JobRecord) -> None:
        config = self._config
        job = record.job
        track_dir = self._library.track_dir(record.target_track_id)
        run = _Run(record)
        self._current = run
        previous_revision: int | None = None
        try:
            # Enough room on the disk?
            needed = int(config.min_free_disk_gb * 1024**3)
            try:
                free = self._disk_free_bytes()
            except OSError:
                free = needed
            if free < needed:
                await self._fail(
                    record,
                    ErrorInfo(
                        code=ErrorCode.DISK_FULL,
                        message=(
                            f"There is not enough free disk space to process a song "
                            f"({free / 1024**3:.1f} GB free, {config.min_free_disk_gb:g} GB needed). "
                            "Delete some songs and try again."
                        ),
                        retryable=True,
                        details={"freeBytes": free, "neededBytes": needed},
                    ),
                )
                return

            if record.kind == "realign":
                track = self._library.get(record.target_track_id)
                if track is None:
                    await self._fail(
                        record,
                        ErrorInfo(code=ErrorCode.NOT_FOUND, message="That song is no longer in the library."),
                    )
                    return
                previous_revision = track.lyrics.revision
                self._library.backup_original_lyrics(track)

            request = PipelineRequest(
                track_id=record.target_track_id,
                job=job.request,
                upload_path=record.upload_path,
                models_dir=str(config.models_dir),
                max_duration_sec=self._settings().max_duration_sec,
                only_stages=[Stage(s) for s in record.only_stages] if record.only_stages else None,
            )

            def prepare() -> None:
                track_dir.mkdir(parents=True, exist_ok=True)
                atomic_write_text(track_dir / REQUEST_FILE, request.to_json_str(indent=2) + "\n")
                config.logs_dir.mkdir(parents=True, exist_ok=True)

            await asyncio.to_thread(prepare)
            if run.cancel_requested:  # cancelled while the folder was being prepared
                await self._mark_cancelled(record)
                return
            try:
                run.log_file = open(config.logs_dir / f"{job.id}.log", "w", encoding="utf-8", errors="replace")
            except OSError:
                run.log_file = None

            job.status, job.stage, job.progress, job.message, job.error = JobStatus.RUNNING, None, 0.0, None, None
            self._save(record)
            log.info("job %s started (%s, track %s)", job.id, record.kind, record.target_track_id)
            await self._hub.broadcast("job.updated", JobUpdated(job=job))

            exit_code, spawn_error = await self._execute(run, track_dir)
            await self._conclude(run, exit_code, spawn_error, previous_revision)
        finally:
            if run.group is not None:
                if run.process is not None and run.process.returncode is None:
                    # Only reached when the server itself is stopping (or a kill did not take).
                    run.group.kill()
                    try:
                        await asyncio.wait_for(run.process.wait(), timeout=5.0)
                    except (asyncio.TimeoutError, OSError):
                        pass
                run.group.close()
            if run.log_file is not None:
                try:
                    run.log_file.close()
                except OSError:
                    pass
            self._current = None
            run.finished.set()

    # ------------------------------------------------------------------ the process

    async def _execute(self, run: _Run, track_dir: Path) -> tuple[int | None, str | None]:
        """Start the pipeline and follow it until it exits. Returns (exit code, spawn error)."""
        config = self._config
        command = [*config.pipeline_cmd, "run", "--request", str(track_dir / REQUEST_FILE), "--workdir", str(track_dir)]
        if run.cancel_requested:
            return None, None
        try:
            process = await asyncio.create_subprocess_exec(
                *command,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(config.pipeline_cwd),
                env=pipeline_environment(config),
                creationflags=creation_flags(),
                limit=1024 * 1024,
            )
        except (OSError, ValueError) as exc:
            log.error("job %s: could not start %s: %s", run.record.job.id, command[0], exc)
            return None, str(exc)

        run.group = ProcessGroup()
        run.group.add(process.pid)
        run.process = process
        run.last_output = time.monotonic()
        if run.cancel_requested:  # cancelled in the instant the process was starting
            await asyncio.to_thread(run.group.kill)

        assert process.stdout is not None and process.stderr is not None
        readers = [
            asyncio.create_task(self._read_stdout(run, process.stdout), name="pipeline-stdout"),
            asyncio.create_task(self._read_stderr(run, process.stderr), name="pipeline-stderr"),
        ]
        waiter = asyncio.create_task(process.wait(), name="pipeline-wait")
        tick = max(0.05, min(1.0, config.job_idle_timeout_sec / 4, config.job_exit_grace_sec / 4))
        killed_at: float | None = None
        try:
            while True:
                done, _ = await asyncio.wait({waiter}, timeout=tick)
                if done:
                    break
                now = time.monotonic()
                if killed_at is not None:
                    if now - killed_at > KILL_WAIT_SEC:
                        log.error("job %s: the pipeline survived being killed; giving up on it", run.record.job.id)
                        break
                    continue
                if run.cancel_requested:
                    killed_at = now  # cancel() has already killed the tree
                elif run.terminal_at is not None and now - run.terminal_at > config.job_exit_grace_sec:
                    run.killed_because = "exit_grace"
                elif run.terminal_at is None and now - run.last_output > config.job_idle_timeout_sec:
                    run.killed_because = "idle"
                if run.killed_because and killed_at is None:
                    log.warning("job %s: killing the pipeline (%s)", run.record.job.id, run.killed_because)
                    killed_at = now
                    await asyncio.to_thread(run.group.kill)
            # Let the readers drain what is left in the pipes.
            if readers:
                await asyncio.wait(readers, timeout=5.0)
        finally:
            for task in (*readers, waiter):
                if not task.done():
                    task.cancel()
            await asyncio.gather(*readers, waiter, return_exceptions=True)
        return process.returncode, None

    @staticmethod
    async def _lines(stream: asyncio.StreamReader) -> AsyncIterator[str]:
        while True:
            try:
                raw = await stream.readline()
            except ValueError:  # one line longer than the buffer: skipped
                continue
            if not raw:
                return
            yield raw.decode("utf-8", errors="replace").rstrip("\r\n")

    async def _read_stderr(self, run: _Run, stream: asyncio.StreamReader) -> None:
        async for line in self._lines(stream):
            run.last_output = time.monotonic()
            if line.strip():
                run.log_line("stderr", line)

    async def _read_stdout(self, run: _Run, stream: asyncio.StreamReader) -> None:
        async for line in self._lines(stream):
            run.last_output = time.monotonic()
            text = line.strip()
            if not text:
                continue
            try:
                event = parse_pipeline_event(text)
            except ValidationError:
                log.info("job %s: pipeline printed a line that is not an event: %.200s", run.record.job.id, text)
                run.log_line("stdout", text)
                continue
            try:
                await self._on_event(run, event)
            except Exception:
                log.exception("job %s: handling a pipeline event failed", run.record.job.id)

    # ------------------------------------------------------------------ events

    async def _on_event(self, run: _Run, event: Any) -> None:
        record, job = run.record, run.record.job
        now = time.monotonic()

        def overall(stage_progress: float) -> float:
            value = ((run.index - 1) + stage_progress) / max(1, run.count)
            return round(min(1.0, max(0.0, value)), 4)

        async def broadcast(stage: Stage, message: str | None) -> None:
            run.last_broadcast = now
            await self._hub.broadcast(
                "job.progress",
                JobProgress(
                    job_id=job.id,
                    stage=stage,
                    index=run.index,
                    count=run.count,
                    progress=run.stage_progress,
                    overall=job.progress,
                    message=message,
                ),
            )

        def persist(force: bool = False) -> None:
            if force or now - run.last_persist >= PROGRESS_PERSIST_GAP_SEC:
                run.last_persist = now
                self._save(record)

        if isinstance(event, EvStageStart):
            run.index, run.count = event.index, max(event.count, event.index)
            run.stage_progress = 0.0
            job.stage, job.progress, job.message = event.stage, overall(0.0), None
            persist(force=True)
            await broadcast(event.stage, None)
        elif isinstance(event, EvProgress):
            run.stage_progress = event.progress
            job.stage, job.progress, job.message = event.stage, overall(event.progress), event.message
            persist()
            if event.progress >= 1.0 or now - run.last_broadcast >= PROGRESS_BROADCAST_GAP_SEC:
                await broadcast(event.stage, event.message)
        elif isinstance(event, EvWarning):
            log.warning("job %s: pipeline warning %s: %s", job.id, event.code, event.message)
            run.log_line("warning", f"{event.code}: {event.message}")
            job.message = event.message
            persist(force=True)
            await broadcast(event.stage, event.message)
        elif isinstance(event, EvStageDone):
            already_full = run.stage_progress >= 1.0
            run.stage_progress = 1.0
            job.stage, job.progress = event.stage, overall(1.0)
            persist(force=True)
            if not already_full:
                await broadcast(event.stage, "Already done earlier." if event.skipped else None)
        elif isinstance(event, (EvDone, EvError)):
            if run.terminal is None:
                run.terminal, run.terminal_at = event, now
            else:
                log.warning("job %s: more than one terminal event; keeping the first", job.id)

    # ------------------------------------------------------------------ the outcome

    async def _conclude(
        self, run: _Run, exit_code: int | None, spawn_error: str | None, previous_revision: int | None
    ) -> None:
        record, job = run.record, run.record.job
        terminal = run.terminal
        details: dict[str, Any] = {"log": "\n".join(run.tail)}
        if exit_code is not None:
            details["exitCode"] = exit_code

        def internal(message: str, **extra: Any) -> ErrorInfo:
            return ErrorInfo(
                code=ErrorCode.INTERNAL, message=message, stage=job.stage, retryable=True, details={**details, **extra}
            )

        # The pipeline said "done" and left cleanly (or had to be pushed out after saying so):
        # the track is complete, even if a cancel arrived a moment too late.
        finished = isinstance(terminal, EvDone) and (exit_code == 0 or run.killed_because == "exit_grace")
        if finished:
            await self._complete(run, previous_revision, details)
            return
        if run.cancel_requested:
            await self._mark_cancelled(record)
            return
        if spawn_error is not None:
            await self._fail(record, internal(MSG_SPAWN, detail=spawn_error[:500]))
        elif run.killed_because == "idle":
            await self._fail(record, internal(MSG_HUNG, idleTimeoutSec=self._config.job_idle_timeout_sec))
        elif isinstance(terminal, EvError) and (exit_code in (0, 1) or run.killed_because == "exit_grace"):
            await self._fail(
                record,
                ErrorInfo(
                    code=terminal.code,
                    message=terminal.message,
                    stage=terminal.stage or job.stage,
                    retryable=terminal.retryable,
                    details=details,
                ),
            )
        else:
            # No terminal event, or an exit code other than 0 or 1: a crash.
            extra = {"reported": terminal.to_json_dict()} if terminal is not None else {}
            await self._fail(record, internal(MSG_CRASH, **extra))

    async def _complete(self, run: _Run, previous_revision: int | None, details: dict[str, Any]) -> None:
        record, job = run.record, run.record.job
        target = record.target_track_id
        terminal = run.terminal
        problems: list[str] = []
        track: Track | None = None
        if isinstance(terminal, EvDone) and terminal.track_id != target:
            problems = [f"the pipeline reported track {terminal.track_id}, but {target} was requested"]
        else:
            try:
                track = await asyncio.to_thread(self._library.read_manifest, target)
            except TrackProblems as exc:
                problems = exc.problems
        if track is None:
            log.error("job %s: the produced track is not valid: %s", job.id, "; ".join(problems[:5]))
            await self._fail(
                record,
                ErrorInfo(
                    code=ErrorCode.INTERNAL,
                    message=MSG_BAD_RESULT,
                    stage=job.stage,
                    retryable=True,
                    details={**details, "problems": problems[:20]},
                ),
            )
            return

        is_new = target not in self._library
        if previous_revision is not None and track.lyrics.revision <= previous_revision:
            # Re-align must move the revision forward whatever the pipeline wrote.
            track.lyrics.revision = previous_revision + 1
            self._library.write(track)
        else:
            self._library.index(track)

        job.status, job.progress, job.track_id = JobStatus.COMPLETED, 1.0, target
        job.stage, job.message, job.error = None, None, None
        self._save(record)
        log.info("job %s completed: track %s (%s)", job.id, target, track.title)
        await self._hub.broadcast("tracks.changed", TracksChanged(reason="added" if is_new else "updated", track_id=target))
        await self._hub.broadcast("job.completed", JobCompleted(job_id=job.id, track_id=target, job=job))

        # The intermediates are not needed any more (re-align works from stems/ and track.json).
        work_dir = self._library.track_dir(target) / WORK_DIR
        if not await asyncio.to_thread(remove_tree, work_dir):
            log.warning("job %s: could not delete %s", job.id, work_dir)
        if record.kind == "create" and record.upload_id:
            await asyncio.to_thread(self._uploads.remove, record.upload_id)
