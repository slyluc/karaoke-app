"""WebSocket contracts: the envelope, every event payload, and the routing table.

``WS_EVENTS`` is the single source of truth for who may send what and where it goes.
The reference implementation of these rules is ``karaoke_contracts.hub.Hub``.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Literal

from pydantic import ConfigDict, Field
from pydantic.alias_generators import to_camel

from .base import Model
from .models import (
    CONTRACTS_VERSION,
    ClientId,
    ErrorCode,
    ErrorInfo,
    Job,
    JobId,
    QueueId,
    Stage,
    TrackId,
)

# --------------------------------------------------------------------------- enums


class Role(StrEnum):
    HOST = "host"
    PHONE = "phone"


class MicStatus(StrEnum):
    OFF = "off"
    CONNECTING = "connecting"
    LIVE = "live"
    SCORE_ONLY = "score_only"


class PlaybackStatus(StrEnum):
    IDLE = "idle"
    LOADING = "loading"
    PLAYING = "playing"
    PAUSED = "paused"
    ENDED = "ended"


class PlaybackAction(StrEnum):
    PLAY = "play"
    PAUSE = "pause"
    SEEK = "seek"
    RESTART = "restart"
    NEXT = "next"
    STOP = "stop"


class QueueAction(StrEnum):
    ADD = "add"
    REMOVE = "remove"
    MOVE = "move"
    CLEAR = "clear"


# --------------------------------------------------------------------------- envelope


class Envelope(Model):
    """Every message the server delivers. ``from`` and ``ts`` are stamped by the server."""

    v: Literal[1] = 1
    type: str
    ts: int = Field(description="Server time in milliseconds since the Unix epoch")
    from_: str = Field(alias="from", description='A clientId, or "server"')
    to: str | None = Field(default=None, description="Recipient clientId, or null for a broadcast")
    payload: dict[str, Any] = Field(default_factory=dict)


class ClientMessage(Model):
    """What a client sends. Any ``from``/``ts`` a client includes is ignored."""

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        serialize_by_alias=True,
        extra="ignore",
        json_schema_serialization_defaults_required=True,
    )

    v: Literal[1] = 1
    type: str
    to: str | None = None
    payload: dict[str, Any] = Field(default_factory=dict)


# --------------------------------------------------------------------------- room


class PhoneInfo(Model):
    client_id: ClientId
    name: str
    color: str
    mic: MicStatus = MicStatus.OFF
    muted: bool = False


class RoomState(Model):
    host_connected: bool
    host_epoch: int = Field(
        description="Increments every time a host joins. Phones re-offer their microphone when it changes."
    )
    max_mics: int
    phones: list[PhoneInfo]


class IceServer(Model):
    urls: list[str]
    username: str | None = None
    credential: str | None = None


class Hello(Model):
    client_id: ClientId
    role: Role
    name: str
    color: str | None = None
    server_ms: int
    contracts_version: str = CONTRACTS_VERSION
    ice_servers: list[IceServer] = Field(default_factory=list)
    room: RoomState


class TimePing(Model):
    t0: float = Field(description="Client clock (ms) when the ping was sent")


class TimePong(Model):
    t0: float
    server_ms: int


class WsError(Model):
    code: ErrorCode
    message: str
    reply_to: str | None = Field(default=None, description="The message type that caused the error")


# --------------------------------------------------------------------------- jobs and library


class JobProgress(Model):
    job_id: JobId
    stage: Stage
    index: int = Field(ge=1)
    count: int = Field(ge=1)
    progress: float = Field(ge=0, le=1, description="Progress within the current stage")
    overall: float = Field(ge=0, le=1, description="Progress of the whole job")
    message: str | None = None


class JobUpdated(Model):
    """Sent on status changes that are not completion or failure (queued, running, cancelled)."""

    job: Job


class JobCompleted(Model):
    job_id: JobId
    track_id: TrackId
    job: Job


class JobFailed(Model):
    job_id: JobId
    error: ErrorInfo
    job: Job


class TracksChanged(Model):
    reason: Literal["added", "updated", "deleted"]
    track_id: TrackId


# --------------------------------------------------------------------------- playback, mixer, queue


class PlaybackState(Model):
    track_id: TrackId | None = None
    status: PlaybackStatus
    position_sec: float = Field(ge=0)
    at_server_ms: int = Field(description="Server time at which position_sec was true")
    rate: float = 1.0
    lyrics_revision: int = 0


class PlaybackCommand(Model):
    action: PlaybackAction
    position_sec: float | None = Field(default=None, ge=0, description="Required for seek")


class StemGains(Model):
    instrumental: float = Field(default=1.0, ge=0, le=1)
    lead: float = Field(default=0.0, ge=0, le=1)
    backing: float = Field(default=1.0, ge=0, le=1)


class MicChannel(Model):
    gain: float = Field(default=1.0, ge=0, le=2)
    muted: bool = False
    reverb: float = Field(default=0.2, ge=0, le=1)


class MixerState(Model):
    stems: StemGains = Field(default_factory=StemGains)
    master: float = Field(default=0.9, ge=0, le=1)
    mic_monitor: bool = Field(default=True, description="false = voices are not played through the speakers")
    mic_master: float = Field(default=0.8, ge=0, le=1)
    mics: dict[str, MicChannel] = Field(default_factory=dict, description="Keyed by phone clientId")


MIXER_PATH_PATTERN = (
    r"^(stems\.(instrumental|lead|backing)|master|micMonitor|micMaster"
    r"|mics\.cli_[0-9a-z]{8}\.(gain|muted|reverb))$"
)


class MixerCommand(Model):
    path: str = Field(pattern=MIXER_PATH_PATTERN, description='For example "stems.backing" or "micMonitor"')
    value: float | bool


class QueueItem(Model):
    queue_id: QueueId
    track_id: TrackId
    title: str
    artist: str | None = None
    requested_by: str = Field(description="Display name of whoever added it")
    requested_by_id: str


class QueueState(Model):
    items: list[QueueItem]


class QueueCommand(Model):
    action: QueueAction
    track_id: TrackId | None = Field(default=None, description="Required for add")
    queue_id: QueueId | None = Field(default=None, description="Required for remove and move")
    to_index: int | None = Field(default=None, ge=0, description="Required for move")


# --------------------------------------------------------------------------- microphones


class MicConstraints(Model):
    """What ``track.getSettings()`` actually reports on the phone, not what was requested.

    ``null`` means the browser did not report that setting (Safari reports only echo cancellation).
    """

    echo_cancellation: bool | None
    noise_suppression: bool | None
    auto_gain_control: bool | None


class MicStateMsg(Model):
    status: MicStatus
    muted: bool = False
    constraints: MicConstraints | None = None


class MicLevel(Model):
    rms: float = Field(ge=0)
    peak: float = Field(ge=0)
    clipping: bool = False
    latency_ms: float | None = Field(default=None, description="Receive-side buffering delay measured by the host")


class MicPanic(Model):
    """No fields: mute every microphone now."""


class PitchFrames(Model):
    start_server_ms: float = Field(description="Server-synced time of the first frame")
    hop_ms: float = Field(gt=0)
    f0: list[float] = Field(description="Hz per frame; 0 means unvoiced")
    rms: list[float] = Field(description="Level per frame, same length as f0")


# --------------------------------------------------------------------------- WebRTC signaling


class RtcOffer(Model):
    conn_id: int = Field(ge=1, description="Increments on every attempt by this phone")
    sdp: str
    ice_restart: bool = False


class RtcAnswer(Model):
    conn_id: int = Field(ge=1)
    sdp: str


class IceCandidate(Model):
    candidate: str
    sdp_mid: str | None = None
    sdp_m_line_index: int | None = None
    username_fragment: str | None = None


class RtcIce(Model):
    conn_id: int = Field(ge=1)
    candidate: IceCandidate | None = Field(description="null marks the end of candidates")


class RtcHangup(Model):
    conn_id: int | None = Field(default=None, description="null means every connection with this peer")
    reason: str


# --------------------------------------------------------------------------- scoring


class ScoreUpdate(Model):
    track_id: TrackId
    client_id: ClientId
    line_id: str
    line_pct: float = Field(ge=0, le=1)
    points: int = Field(ge=0)
    total: int = Field(ge=0)
    streak: int = Field(ge=0)


class ScoreResult(Model):
    client_id: ClientId
    name: str
    total: int = Field(ge=0)
    accuracy_pct: float = Field(ge=0, le=1)
    rank: int = Field(ge=1)


class ScoreFinal(Model):
    track_id: TrackId
    results: list[ScoreResult]


# --------------------------------------------------------------------------- routing table


class Route(StrEnum):
    DIRECT = "direct"  # server -> one client (hello, time.pong, error)
    ALL = "all"  # server -> everyone
    SERVER = "server"  # client -> handled by the hub, not forwarded
    TO_HOST = "to_host"  # phone -> the host
    TO_PHONE = "to_phone"  # host -> the phone named in `to`
    PEER = "peer"  # phone -> host, or host -> the phone named in `to`
    OTHERS = "others"  # sender -> everyone else


@dataclass(frozen=True)
class EventSpec:
    type: str
    payload: type[Model]
    senders: frozenset[str]  # any of "server", "host", "phone"
    route: Route
    cached: bool = False  # the hub keeps the last one and replays it to whoever joins
    droppable: bool = False  # high-rate: silently dropped when the recipient is missing


def _spec(
    type_: str,
    payload: type[Model],
    senders: str,
    route: Route,
    *,
    cached: bool = False,
    droppable: bool = False,
) -> EventSpec:
    return EventSpec(type_, payload, frozenset(senders.split("|")), route, cached, droppable)


_SPECS: tuple[EventSpec, ...] = (
    _spec("hello", Hello, "server", Route.DIRECT),
    _spec("error", WsError, "server", Route.DIRECT),
    _spec("time.ping", TimePing, "host|phone", Route.SERVER),
    _spec("time.pong", TimePong, "server", Route.DIRECT),
    _spec("room.state", RoomState, "server", Route.ALL),
    _spec("job.progress", JobProgress, "server", Route.ALL),
    _spec("job.updated", JobUpdated, "server", Route.ALL),
    _spec("job.completed", JobCompleted, "server", Route.ALL),
    _spec("job.failed", JobFailed, "server", Route.ALL),
    _spec("tracks.changed", TracksChanged, "server", Route.ALL),
    _spec("playback.state", PlaybackState, "host", Route.OTHERS, cached=True),
    _spec("playback.command", PlaybackCommand, "phone", Route.TO_HOST),
    _spec("mixer.state", MixerState, "host", Route.OTHERS, cached=True),
    _spec("mixer.command", MixerCommand, "phone", Route.TO_HOST),
    _spec("queue.state", QueueState, "server", Route.ALL),
    _spec("queue.command", QueueCommand, "host|phone", Route.SERVER),
    _spec("mic.state", MicStateMsg, "phone", Route.OTHERS),
    _spec("mic.level", MicLevel, "host", Route.TO_PHONE, droppable=True),
    _spec("mic.panic", MicPanic, "phone", Route.TO_HOST),
    _spec("pitch.frames", PitchFrames, "phone", Route.TO_HOST, droppable=True),
    _spec("rtc.offer", RtcOffer, "phone", Route.TO_HOST),
    _spec("rtc.answer", RtcAnswer, "host", Route.TO_PHONE),
    _spec("rtc.ice", RtcIce, "host|phone", Route.PEER),
    _spec("rtc.hangup", RtcHangup, "server|host|phone", Route.PEER),
    _spec("score.update", ScoreUpdate, "host", Route.OTHERS),
    _spec("score.final", ScoreFinal, "host", Route.OTHERS),
)

WS_EVENTS: dict[str, EventSpec] = {spec.type: spec for spec in _SPECS}


def payload_model(type_: str) -> type[Model]:
    return WS_EVENTS[type_].payload
