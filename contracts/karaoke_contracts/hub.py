"""Reference WebSocket hub: the executable form of the routing rules in ``ws.WS_EVENTS``.

It is transport-free. A connection is anything with an async ``send(dict)``. The mock hub
uses this class as-is, and the real server wraps it (adding auth, TLS and persistence), so
both behave identically.
"""
from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from pydantic import ValidationError

from .base import Model
from .models import CLIENT_ID_PATTERN, ErrorCode, new_client_id, new_queue_id
from .ws import (
    WS_EVENTS,
    ClientMessage,
    EventSpec,
    Hello,
    IceServer,
    MicStatus,
    PhoneInfo,
    QueueAction,
    QueueCommand,
    QueueItem,
    QueueState,
    Role,
    RoomState,
    Route,
    RtcHangup,
    TimePong,
    WsError,
)

log = logging.getLogger("karaoke.hub")

SendFn = Callable[[dict[str, Any]], Awaitable[None]]
CloseFn = Callable[[], Awaitable[None]]
# Returns (title, artist) for a track id, or None when the track does not exist.
TrackLookup = Callable[[str], "tuple[str, str | None] | None"]
QueueListener = Callable[[list[QueueItem]], None]

PHONE_COLORS = ("#ff5c8a", "#4dd0e1", "#ffd54f", "#9ccc65", "#b388ff", "#ff8a65", "#4fc3f7", "#f06292")
MAX_NAME_LENGTH = 24

_CLIENT_ID_RE = re.compile(CLIENT_ID_PATTERN)
_MDNS_RE = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\.local")


@dataclass(eq=False)
class Connection:
    client_id: str
    role: Role
    name: str
    color: str | None
    send: SendFn
    close: CloseFn | None = None
    is_loopback: bool = False
    mic: MicStatus = MicStatus.OFF
    muted: bool = False


class Hub:
    def __init__(
        self,
        *,
        max_mics: int = 4,
        lan_ip: str | None = None,
        rewrite_mdns: bool = True,
        ice_servers: list[IceServer] | None = None,
        track_lookup: TrackLookup | None = None,
        on_queue_changed: QueueListener | None = None,
        queue: list[QueueItem] | None = None,
        now_ms: Callable[[], int] | None = None,
    ) -> None:
        self.max_mics = max_mics
        self.lan_ip = lan_ip
        self.rewrite_mdns = rewrite_mdns
        self.ice_servers = list(ice_servers or [])
        self.clients: dict[str, Connection] = {}
        self.queue: list[QueueItem] = list(queue or [])
        self._track_lookup = track_lookup
        self._on_queue_changed = on_queue_changed
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._host_id: str | None = None
        self._host_epoch = 0
        self._cache: dict[str, dict[str, Any]] = {}
        self._phone_counter = 0

    # ------------------------------------------------------------------ queries

    @property
    def host(self) -> Connection | None:
        return self.clients.get(self._host_id) if self._host_id else None

    def phones(self) -> list[Connection]:
        return [c for c in self.clients.values() if c.role is Role.PHONE]

    def room_state(self) -> RoomState:
        return RoomState(
            host_connected=self.host is not None,
            host_epoch=self._host_epoch,
            max_mics=self.max_mics,
            phones=[
                PhoneInfo(client_id=c.client_id, name=c.name, color=c.color or PHONE_COLORS[0], mic=c.mic, muted=c.muted)
                for c in self.phones()
            ],
        )

    def cached(self, type_: str) -> dict[str, Any] | None:
        """Payload of the last cached message of this type (for example ``playback.state``)."""
        env = self._cache.get(type_)
        return env["payload"] if env else None

    # ------------------------------------------------------------------ lifecycle

    async def join(
        self,
        *,
        role: Role,
        send: SendFn,
        name: str | None = None,
        client_id: str | None = None,
        is_loopback: bool = False,
        close: CloseFn | None = None,
    ) -> Connection:
        role = Role(role)
        if not client_id or not _CLIENT_ID_RE.match(client_id):
            client_id = new_client_id()

        # Same client reconnecting: the newer socket wins.
        previous = self.clients.get(client_id)
        if previous is not None:
            await self._evict(previous, ErrorCode.CLIENT_REPLACED, "this client connected again elsewhere")
            if previous.role is Role.PHONE and self.host is not None:
                await self._send_hangup(self.host, from_=client_id, reason="peer_reconnected")

        # A new host page replaces the old one.
        replaced_host = False
        if role is Role.HOST and self.host is not None:
            await self._evict(self.host, ErrorCode.HOST_REPLACED, "another host page took over")
            replaced_host = True

        if role is Role.PHONE:
            self._phone_counter += 1
            color: str | None = PHONE_COLORS[(self._phone_counter - 1) % len(PHONE_COLORS)]
            clean = _clean_name(name) or f"Singer {self._phone_counter}"
        else:
            color = None
            clean = _clean_name(name) or "Host"

        conn = Connection(client_id, role, clean, color, send, close, is_loopback)
        self.clients[client_id] = conn
        if role is Role.HOST:
            self._host_id = client_id
            self._host_epoch += 1
            if replaced_host:
                for phone in self.phones():
                    phone.mic, phone.muted = MicStatus.OFF, False
                    await self._send_hangup(phone, from_="server", reason="host_left")

        await self.send_to(
            conn,
            "hello",
            Hello(
                client_id=client_id,
                role=role,
                name=clean,
                color=color,
                server_ms=self._now_ms(),
                ice_servers=self.ice_servers,
                room=self.room_state(),
            ),
        )
        for cached in self._cache.values():
            await self._send(conn, cached)
        await self.send_to(conn, "queue.state", QueueState(items=self.queue))
        await self._broadcast_room()
        return conn

    async def leave(self, conn: Connection) -> None:
        if self.clients.get(conn.client_id) is not conn:
            return  # already replaced or evicted
        del self.clients[conn.client_id]
        if conn.role is Role.HOST:
            self._host_id = None
            for phone in self.phones():
                phone.mic, phone.muted = MicStatus.OFF, False
                await self._send_hangup(phone, from_="server", reason="host_left")
        elif self.host is not None:
            await self._send_hangup(self.host, from_=conn.client_id, reason="peer_left")
        await self._broadcast_room()

    # ------------------------------------------------------------------ inbound

    async def receive(self, conn: Connection, raw: Any) -> None:
        """Handle one decoded JSON message from a client."""
        if self.clients.get(conn.client_id) is not conn:
            return
        try:
            msg = ClientMessage.model_validate(raw)
        except ValidationError:
            await self.send_error(conn, ErrorCode.BAD_REQUEST, "malformed message")
            return
        spec = WS_EVENTS.get(msg.type)
        if spec is None:
            await self.send_error(conn, ErrorCode.UNKNOWN_TYPE, f"unknown message type {msg.type!r}", msg.type)
            return
        if conn.role.value not in spec.senders:
            await self.send_error(conn, ErrorCode.FORBIDDEN, f"a {conn.role.value} may not send {msg.type}", msg.type)
            return
        try:
            payload = spec.payload.model_validate(msg.payload)
        except ValidationError as exc:
            first = exc.errors()[0]
            where = ".".join(str(p) for p in first.get("loc", ()))
            await self.send_error(
                conn, ErrorCode.VALIDATION_ERROR, f"{msg.type}: {where}: {first.get('msg', 'invalid')}", msg.type
            )
            return

        handler = getattr(self, "_on_" + msg.type.replace(".", "_"), None)
        if handler is not None and await handler(conn, payload) is False:
            return
        await self._route(conn, spec, msg, payload)

    async def _route(self, conn: Connection, spec: EventSpec, msg: ClientMessage, payload: Model) -> None:
        route = spec.route
        if route is Route.PEER:
            route = Route.TO_HOST if conn.role is Role.PHONE else Route.TO_PHONE

        if route is Route.SERVER:
            return
        if route is Route.TO_HOST:
            host = self.host
            if host is None or host is conn:
                if not spec.droppable:
                    await self.send_error(conn, ErrorCode.NO_HOST, "no host is connected", spec.type)
                return
            await self._send(host, self._envelope(spec.type, payload, from_=conn.client_id, to=host.client_id))
        elif route is Route.TO_PHONE:
            target = self.clients.get(msg.to or "")
            if target is None or target.role is not Role.PHONE:
                if not spec.droppable:
                    await self.send_error(conn, ErrorCode.NOT_FOUND, f"no phone with id {msg.to!r}", spec.type)
                return
            await self._send(target, self._envelope(spec.type, payload, from_=conn.client_id, to=target.client_id))
        elif route is Route.OTHERS:
            env = self._envelope(spec.type, payload, from_=conn.client_id)
            if spec.cached:
                self._cache[spec.type] = env
            for other in list(self.clients.values()):
                if other is not conn:
                    await self._send(other, env)

    # ------------------------------------------------------------------ per-type side effects
    # A handler returning False stops the message from being forwarded.

    async def _on_time_ping(self, conn: Connection, payload: Any) -> bool:
        await self.send_to(conn, "time.pong", TimePong(t0=payload.t0, server_ms=self._now_ms()))
        return False

    async def _on_mic_state(self, conn: Connection, payload: Any) -> bool:
        if payload.status is not MicStatus.OFF and not await self._claim_mic(conn, "mic.state"):
            return False
        conn.mic, conn.muted = payload.status, payload.muted
        await self._broadcast_room()
        return True

    async def _on_rtc_offer(self, conn: Connection, payload: Any) -> bool:
        if not await self._claim_mic(conn, "rtc.offer"):
            return False
        if conn.mic is MicStatus.OFF:
            conn.mic = MicStatus.CONNECTING
            await self._broadcast_room()
        return True

    async def _on_rtc_answer(self, conn: Connection, payload: Any) -> bool:
        payload.sdp = self._rewrite(conn, payload.sdp)
        return True

    async def _on_rtc_ice(self, conn: Connection, payload: Any) -> bool:
        if payload.candidate is not None:
            payload.candidate.candidate = self._rewrite(conn, payload.candidate.candidate)
        return True

    async def _on_queue_command(self, conn: Connection, payload: QueueCommand) -> bool:
        action = payload.action
        if action is QueueAction.ADD:
            if payload.track_id is None:
                await self.send_error(conn, ErrorCode.BAD_REQUEST, "add needs trackId", "queue.command")
                return False
            info = self._track_lookup(payload.track_id) if self._track_lookup else (payload.track_id, None)
            if info is None:
                await self.send_error(conn, ErrorCode.NOT_FOUND, "no such track", "queue.command")
                return False
            self.queue.append(
                QueueItem(
                    queue_id=new_queue_id(),
                    track_id=payload.track_id,
                    title=info[0],
                    artist=info[1],
                    requested_by=conn.name,
                    requested_by_id=conn.client_id,
                )
            )
        elif action is QueueAction.CLEAR:
            self.queue.clear()
        else:
            index = next((i for i, item in enumerate(self.queue) if item.queue_id == payload.queue_id), None)
            if index is None:
                await self.send_error(conn, ErrorCode.NOT_FOUND, "no such queue item", "queue.command")
                return False
            if action is QueueAction.REMOVE:
                del self.queue[index]
            else:  # MOVE
                if payload.to_index is None:
                    await self.send_error(conn, ErrorCode.BAD_REQUEST, "move needs toIndex", "queue.command")
                    return False
                item = self.queue.pop(index)
                self.queue.insert(min(payload.to_index, len(self.queue)), item)
        await self._queue_changed()
        return False

    # ------------------------------------------------------------------ server-originated

    async def broadcast(self, type_: str, payload: Model | dict[str, Any], *, exclude: Connection | None = None) -> None:
        env = self._envelope(type_, payload)
        for conn in list(self.clients.values()):
            if conn is not exclude:
                await self._send(conn, env)

    async def send_to(self, conn: Connection, type_: str, payload: Model | dict[str, Any]) -> None:
        await self._send(conn, self._envelope(type_, payload, to=conn.client_id))

    async def send_error(self, conn: Connection, code: ErrorCode, message: str, reply_to: str | None = None) -> None:
        await self.send_to(conn, "error", WsError(code=code, message=message, reply_to=reply_to))

    async def remove_track_from_queue(self, track_id: str) -> None:
        """Call when a track is deleted from the library."""
        kept = [item for item in self.queue if item.track_id != track_id]
        if len(kept) != len(self.queue):
            self.queue[:] = kept
            await self._queue_changed()

    # ------------------------------------------------------------------ internals

    def _envelope(
        self, type_: str, payload: Model | dict[str, Any], *, from_: str = "server", to: str | None = None
    ) -> dict[str, Any]:
        body = payload.to_json_dict() if isinstance(payload, Model) else payload
        return {"v": 1, "type": type_, "ts": self._now_ms(), "from": from_, "to": to, "payload": body}

    async def _send(self, conn: Connection, env: dict[str, Any]) -> None:
        try:
            await conn.send(env)
        except Exception:  # a dead socket must not break delivery to the others
            log.debug("send to %s failed", conn.client_id, exc_info=True)

    async def _send_hangup(self, conn: Connection, *, from_: str, reason: str) -> None:
        env = self._envelope("rtc.hangup", RtcHangup(conn_id=None, reason=reason), from_=from_, to=conn.client_id)
        await self._send(conn, env)

    async def _evict(self, conn: Connection, code: ErrorCode, message: str) -> None:
        self.clients.pop(conn.client_id, None)
        if self._host_id == conn.client_id:
            self._host_id = None
        await self.send_error(conn, code, message)
        if conn.close is not None:
            try:
                await conn.close()
            except Exception:
                log.debug("close of %s failed", conn.client_id, exc_info=True)

    async def _broadcast_room(self) -> None:
        await self.broadcast("room.state", self.room_state())

    async def _claim_mic(self, conn: Connection, reply_to: str) -> bool:
        """A phone that is not yet using a microphone slot needs a free one."""
        if conn.mic is not MicStatus.OFF:
            return True
        in_use = sum(1 for c in self.phones() if c is not conn and c.mic is not MicStatus.OFF)
        if in_use >= self.max_mics:
            await self.send_error(conn, ErrorCode.ROOM_FULL, f"all {self.max_mics} microphone slots are in use", reply_to)
            return False
        return True

    def _rewrite(self, conn: Connection, text: str) -> str:
        """Swap mDNS ``.local`` names for the LAN IP in what a loopback host sends to phones."""
        if self.rewrite_mdns and self.lan_ip and conn.role is Role.HOST and conn.is_loopback:
            return _MDNS_RE.sub(self.lan_ip, text)
        return text

    async def _queue_changed(self) -> None:
        if self._on_queue_changed is not None:
            self._on_queue_changed(list(self.queue))
        await self.broadcast("queue.state", QueueState(items=self.queue))


def _clean_name(name: str | None) -> str:
    return " ".join((name or "").split())[:MAX_NAME_LENGTH]
