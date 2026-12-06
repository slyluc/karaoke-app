"""Core contracts: tracks, jobs, pipeline events and REST bodies.

See ``contracts/README.md`` for the prose rules that go with these types.
"""
from __future__ import annotations

import secrets
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Any, Literal, Union

from pydantic import Field, TypeAdapter, model_validator

from .base import Model

CONTRACTS_VERSION = "1.0.0"
SCHEMA_VERSION = 1

# --------------------------------------------------------------------------- ids

_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"

TRACK_ID_PATTERN = r"^trk_[0-9a-z]{12}$"
JOB_ID_PATTERN = r"^job_[0-9a-z]{12}$"
UPLOAD_ID_PATTERN = r"^upl_[0-9a-z]{12}$"
CLIENT_ID_PATTERN = r"^cli_[0-9a-z]{8}$"
QUEUE_ID_PATTERN = r"^q_[0-9a-z]{8}$"

TrackId = Annotated[str, Field(pattern=TRACK_ID_PATTERN)]
JobId = Annotated[str, Field(pattern=JOB_ID_PATTERN)]
UploadId = Annotated[str, Field(pattern=UPLOAD_ID_PATTERN)]
ClientId = Annotated[str, Field(pattern=CLIENT_ID_PATTERN)]
QueueId = Annotated[str, Field(pattern=QUEUE_ID_PATTERN)]


def new_id(prefix: str, length: int = 12) -> str:
    return f"{prefix}_" + "".join(secrets.choice(_ID_ALPHABET) for _ in range(length))


def new_track_id() -> str:
    return new_id("trk")


def new_job_id() -> str:
    return new_id("job")


def new_upload_id() -> str:
    return new_id("upl")


def new_client_id() -> str:
    return new_id("cli", 8)


def new_queue_id() -> str:
    return new_id("q", 8)


# --------------------------------------------------------------------------- enums


class Stage(StrEnum):
    INGEST = "ingest"
    SEPARATE = "separate"
    SPLIT_VOCALS = "split_vocals"
    LYRICS = "lyrics"
    PITCH = "pitch"
    FINALIZE = "finalize"


STAGE_ORDER: tuple[Stage, ...] = (
    Stage.INGEST,
    Stage.SEPARATE,
    Stage.SPLIT_VOCALS,
    Stage.LYRICS,
    Stage.PITCH,
    Stage.FINALIZE,
)


class JobStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class LyricsStatus(StrEnum):
    ALIGNED = "aligned"
    NEEDS_REVIEW = "needs_review"
    NONE = "none"


class LyricsSource(StrEnum):
    PROVIDED = "provided"
    LRCLIB = "lrclib"
    TRANSCRIBED = "transcribed"
    NONE = "none"


class ErrorCode(StrEnum):
    # Pipeline
    INVALID_URL = "INVALID_URL"
    VIDEO_UNAVAILABLE = "VIDEO_UNAVAILABLE"
    DOWNLOAD_FAILED = "DOWNLOAD_FAILED"
    TOO_LONG = "TOO_LONG"
    UNSUPPORTED_MEDIA = "UNSUPPORTED_MEDIA"
    GPU_UNAVAILABLE = "GPU_UNAVAILABLE"
    GPU_OOM = "GPU_OOM"
    MODEL_DOWNLOAD_FAILED = "MODEL_DOWNLOAD_FAILED"
    NO_VOCALS_DETECTED = "NO_VOCALS_DETECTED"
    ALIGNMENT_FAILED = "ALIGNMENT_FAILED"
    DISK_FULL = "DISK_FULL"
    CANCELLED = "CANCELLED"
    INTERNAL = "INTERNAL"
    # REST and WebSocket hub
    BAD_REQUEST = "BAD_REQUEST"
    VALIDATION_ERROR = "VALIDATION_ERROR"
    UNAUTHORIZED = "UNAUTHORIZED"
    FORBIDDEN = "FORBIDDEN"
    NOT_FOUND = "NOT_FOUND"
    CONFLICT = "CONFLICT"
    UNKNOWN_TYPE = "UNKNOWN_TYPE"
    ROOM_FULL = "ROOM_FULL"
    NO_HOST = "NO_HOST"
    HOST_REPLACED = "HOST_REPLACED"
    CLIENT_REPLACED = "CLIENT_REPLACED"


# Warning codes the pipeline may emit (free-form strings; these are the known ones).
WARNING_CODES: tuple[str, ...] = (
    "VRAM_FALLBACK",
    "CPU_FALLBACK",
    "MODEL_FALLBACK",
    "BACKING_SPLIT_FAILED",
    "LRCLIB_MISS",
    "ALIGNMENT_LOW_CONFIDENCE",
    "ALIGNMENT_FAILED",
    "NO_VOCALS_DETECTED",
    "PITCH_FAILED",
)

# --------------------------------------------------------------------------- track


class Stem(Model):
    path: str = Field(description="Path relative to the track directory, forward slashes")
    format: Literal["flac"] = "flac"
    peak_db: float | None = Field(default=None, description="Sample peak in dBFS")


class Stems(Model):
    instrumental: Stem
    lead: Stem
    backing: Stem | None = Field(description="null when the lead/backing split was skipped or failed")


class Audio(Model):
    sample_rate: Literal[44100] = 44100
    channels: Literal[2] = 2
    loudness_lufs: float | None = Field(default=None, description="Integrated loudness of the original mix")
    stems: Stems


class Word(Model):
    text: str
    start: float = Field(ge=0, description="Seconds from the start of the stems")
    end: float = Field(ge=0)
    confidence: float | None = Field(default=None, ge=0, le=1)


class Line(Model):
    id: str
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str
    words: list[Word]


class Lyrics(Model):
    status: LyricsStatus
    source: LyricsSource
    revision: int = Field(default=0, ge=0, description="Incremented on every edit")
    offset_ms: int = Field(default=0, description="User-set global shift applied at render time")
    lines: list[Line] = Field(default_factory=list)


class TrackSource(Model):
    kind: Literal["youtube", "upload"]
    url: str | None = None
    video_id: str | None = None
    filename: str | None = None


class PitchRef(Model):
    path: str
    hop_ms: float = Field(gt=0)


class PitchData(Model):
    """Contents of the file a ``PitchRef`` points to."""

    hop_ms: float = Field(gt=0)
    f0: list[float] = Field(description="Fundamental frequency in Hz per hop; 0 means unvoiced")


class PipelineInfo(Model):
    models: dict[str, str] = Field(default_factory=dict, description="stage -> model actually used")
    stage_sec: dict[str, float] = Field(default_factory=dict, description="stage -> seconds taken")
    warnings: list[str] = Field(default_factory=list)


class Track(Model):
    """``track.json`` and the body of ``GET /api/tracks/{id}``."""

    schema_version: Literal[1] = 1
    id: TrackId
    title: str
    artist: str | None = None
    duration_sec: float = Field(gt=0)
    language: str | None = Field(default=None, description="ISO 639-1, for example en or da")
    created_at: datetime
    thumbnail: str | None = Field(default=None, description="Path relative to the track directory")
    source: TrackSource
    audio: Audio
    lyrics: Lyrics
    pitch: PitchRef | None = None
    pipeline: PipelineInfo = Field(default_factory=PipelineInfo)


class TrackSummary(Model):
    """One row of ``GET /api/tracks``."""

    id: TrackId
    title: str
    artist: str | None = None
    duration_sec: float
    language: str | None = None
    created_at: datetime
    thumbnail: str | None = None
    lyrics_status: LyricsStatus
    has_backing: bool
    has_pitch: bool

    @classmethod
    def from_track(cls, track: Track) -> "TrackSummary":
        return cls(
            id=track.id,
            title=track.title,
            artist=track.artist,
            duration_sec=track.duration_sec,
            language=track.language,
            created_at=track.created_at,
            thumbnail=track.thumbnail,
            lyrics_status=track.lyrics.status,
            has_backing=track.audio.stems.backing is not None,
            has_pitch=track.pitch is not None,
        )


# --------------------------------------------------------------------------- errors


class ErrorInfo(Model):
    code: ErrorCode
    message: str
    stage: Stage | None = None
    retryable: bool = False
    details: dict[str, Any] = Field(default_factory=dict)


class ApiError(Model):
    """Body of every non-2xx REST response."""

    error: ErrorInfo


# --------------------------------------------------------------------------- jobs


class YoutubeSource(Model):
    kind: Literal["youtube"] = "youtube"
    url: str


class UploadSource(Model):
    kind: Literal["upload"] = "upload"
    upload_id: UploadId


JobSource = Annotated[Union[YoutubeSource, UploadSource], Field(discriminator="kind")]


class JobOptions(Model):
    split_backing: bool = True
    pitch: bool = True
    use_lrclib: bool = False


class SyncedLine(Model):
    """A lyric line whose start was set by hand (tap-along in the editor)."""

    text: str = Field(min_length=1)
    start: float = Field(ge=0, description="Seconds from the start of the stems where the line begins")


def _check_synced(lines: list[SyncedLine] | None) -> None:
    if lines is None:
        return
    if not lines:
        raise ValueError("syncedLines must not be empty; leave it out instead")
    for before, after in zip(lines, lines[1:]):
        if after.start < before.start:
            raise ValueError("syncedLines must be in order of their start times")


class JobRequest(Model):
    """Body of ``POST /api/jobs``."""

    source: JobSource
    lyrics_text: str | None = Field(default=None, description="Pasted lyrics, one line per sung line")
    language: str | None = Field(default=None, description="ISO 639-1; null means auto-detect")
    title: str | None = Field(default=None, description="Overrides the detected title")
    artist: str | None = Field(default=None, description="Overrides the detected artist")
    options: JobOptions = Field(default_factory=JobOptions)
    synced_lines: list[SyncedLine] | None = Field(
        default=None,
        description="Lines with hand-set start times (v1.2.0). When given, they replace lyricsText and the "
        "words of each line are timed inside the window from its start to the next line's start",
    )

    @model_validator(mode="after")
    def _synced_in_order(self) -> "JobRequest":
        _check_synced(self.synced_lines)
        return self


class Job(Model):
    id: JobId
    status: JobStatus
    stage: Stage | None = None
    progress: float = Field(default=0.0, ge=0, le=1, description="Overall progress of the whole job")
    message: str | None = None
    request: JobRequest
    track_id: TrackId | None = None
    error: ErrorInfo | None = None
    created_at: datetime
    updated_at: datetime


class PipelineRequest(Model):
    """The ``--request`` file the server writes for one pipeline run."""

    track_id: TrackId
    job: JobRequest
    upload_path: str | None = Field(default=None, description="Absolute path of the uploaded file")
    models_dir: str = Field(description="Absolute path of the model cache directory")
    max_duration_sec: int = 600
    only_stages: list[Stage] | None = Field(
        default=None, description="Restrict the run to these stages (used by re-align)"
    )


# --------------------------------------------------------------------------- pipeline events (NDJSON on stdout)


class EvStageStart(Model):
    event: Literal["stage_start"] = "stage_start"
    stage: Stage
    index: int = Field(ge=1, description="1-based position among the stages of this run")
    count: int = Field(ge=1)


class EvProgress(Model):
    event: Literal["progress"] = "progress"
    stage: Stage
    progress: float = Field(ge=0, le=1, description="Progress within this stage")
    message: str | None = None


class EvWarning(Model):
    event: Literal["warning"] = "warning"
    stage: Stage
    code: str
    message: str


class EvStageDone(Model):
    event: Literal["stage_done"] = "stage_done"
    stage: Stage
    seconds: float = Field(ge=0)
    skipped: bool = Field(default=False, description="True when a previous run's output was reused")


class EvDone(Model):
    event: Literal["done"] = "done"
    track_id: TrackId
    manifest: str = "track.json"


class EvError(Model):
    event: Literal["error"] = "error"
    stage: Stage | None = None
    code: ErrorCode
    message: str
    retryable: bool = False


PipelineEvent = Annotated[
    Union[EvStageStart, EvProgress, EvWarning, EvStageDone, EvDone, EvError],
    Field(discriminator="event"),
]

_pipeline_event_adapter: TypeAdapter[Any] = TypeAdapter(PipelineEvent)


def parse_pipeline_event(line: str | bytes | dict[str, Any]) -> Any:
    """Parse one NDJSON line (or an already-decoded object) into a pipeline event.

    Raises ``pydantic.ValidationError`` when the line is not a valid event.
    """
    if isinstance(line, dict):
        return _pipeline_event_adapter.validate_python(line)
    return _pipeline_event_adapter.validate_json(line)


# --------------------------------------------------------------------------- REST bodies


class UploadResponse(Model):
    upload_id: UploadId
    filename: str
    size_bytes: int


class CreateJobResponse(Model):
    """``202`` with ``job`` for new work; ``200`` with ``existing_track_id`` when the video is already in the library."""

    job: Job | None = None
    existing_track_id: TrackId | None = None


class JobList(Model):
    jobs: list[Job]


class TrackList(Model):
    tracks: list[TrackSummary]


class LyricsUpdate(Model):
    """Body of ``PUT /api/tracks/{id}/lyrics``."""

    base_revision: int = Field(ge=0, description="Revision the edit was based on; mismatch gives 409 CONFLICT")
    offset_ms: int = 0
    lines: list[Line]


class RealignRequest(Model):
    """Body of ``POST /api/tracks/{id}/realign``."""

    lyrics_text: str
    language: str | None = None
    synced_lines: list[SyncedLine] | None = Field(
        default=None,
        description="Hand-set line starts (v1.2.0): keep each line where it starts and time only its words",
    )

    @model_validator(mode="after")
    def _synced_in_order(self) -> "RealignRequest":
        _check_synced(self.synced_lines)
        return self


class SessionInfo(Model):
    """``GET /api/session`` (loopback only): how phones join."""

    join_url: str
    setup_url: str
    join_qr_svg: str
    setup_qr_svg: str
    lan_ip: str
    port: int
    setup_port: int
    token: str


class Settings(Model):
    hold_processing_during_playback: bool = False
    use_lrclib_by_default: bool = False
    max_duration_sec: int = Field(default=600, ge=30)


class GpuInfo(Model):
    name: str
    vram_total_mb: int
    vram_free_mb: int | None = None


class PipelineHealth(Model):
    ok: bool
    detail: str | None = None


class Health(Model):
    status: Literal["ok", "degraded"]
    contracts_version: str = CONTRACTS_VERSION
    server_version: str
    gpu: GpuInfo | None = None
    disk_free_gb: float
    pipeline: PipelineHealth


class DoctorCheck(Model):
    name: str
    ok: bool
    detail: str | None = None


class DoctorReport(Model):
    """JSON printed by ``python -m karaoke_pipeline doctor``."""

    ok: bool
    gpu: GpuInfo | None = None
    checks: list[DoctorCheck]
