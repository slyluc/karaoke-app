"""The ``/ws`` endpoint: sockets, access rule and close codes around ``karaoke_contracts.hub.Hub``.

All routing lives in the contract's ``Hub``; this module only

- applies the access rule and answers with the documented close codes
  (4400 bad parameters, 4401 unauthorised, 4403 host role from another device),
- gives every socket an outbox with its own writer task, so one stalled phone cannot
  hold up a broadcast to everyone else (or the job runner),
- closes every socket when the server stops.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from typing import Any

from karaoke_contracts import ErrorCode
from karaoke_contracts.hub import Connection, Hub
from karaoke_contracts.ws import Role, WsError
from starlette.websockets import WebSocket, WebSocketDisconnect

from .access import WS_CLOSE_BAD_PARAMS, WS_CLOSE_FORBIDDEN, WS_CLOSE_UNAUTHORIZED, access_of

log = logging.getLogger("karaoke.ws")

WS_CLOSE_NORMAL = 1000
WS_CLOSE_GOING_AWAY = 1001
WS_CLOSE_TOO_SLOW = 1013  # "try again later"


@dataclass(frozen=True)
class _Close:
    code: int
    reason: str


class ClientSocket:
    """One WebSocket with an outbox. ``send`` and ``close`` are what the hub calls."""

    def __init__(self, websocket: WebSocket, *, max_pending: int) -> None:
        self._websocket = websocket
        self._max_pending = max_pending
        self._queue: asyncio.Queue[dict[str, Any] | _Close] = asyncio.Queue()
        self.closed = False

    async def send(self, envelope: dict[str, Any]) -> None:
        """Queue a message. Never waits for the network."""
        if self.closed:
            raise ConnectionError("socket is closed")
        if self._queue.qsize() >= self._max_pending:
            log.warning("a client is not reading its messages; disconnecting it")
            self._drop_pending()
            self.closed = True
            self._queue.put_nowait(_Close(WS_CLOSE_TOO_SLOW, "connection too slow"))
            raise ConnectionError("client too slow")
        self._queue.put_nowait(envelope)

    async def close(self, code: int = WS_CLOSE_NORMAL, reason: str = "") -> None:
        """Close after everything already queued has been sent."""
        if not self.closed:
            self.closed = True
            self._queue.put_nowait(_Close(code, reason))

    def _drop_pending(self) -> None:
        while not self._queue.empty():
            self._queue.get_nowait()

    async def writer(self) -> None:
        """Send queued messages in order until a close is queued or the socket dies."""
        while True:
            item = await self._queue.get()
            try:
                if isinstance(item, _Close):
                    await self._websocket.close(code=item.code, reason=item.reason)
                    return
                await self._websocket.send_text(json.dumps(item, separators=(",", ":"), ensure_ascii=False))
            except Exception:  # the peer went away; the receive loop notices and cleans up
                self.closed = True
                self._drop_pending()
                return


class Realtime:
    def __init__(self, hub: Hub, *, max_pending: int = 2000) -> None:
        self._hub = hub
        self._max_pending = max_pending
        self._sockets: dict[ClientSocket, asyncio.Task[None]] = {}

    @property
    def connection_count(self) -> int:
        return len(self._sockets)

    async def _refuse(self, websocket: WebSocket, code: ErrorCode, message: str, close_code: int) -> None:
        """Tell the client why (the hub client stops reconnecting on UNAUTHORIZED), then close."""
        envelope = {
            "v": 1,
            "type": "error",
            "ts": int(time.time() * 1000),
            "from": "server",
            "to": None,
            "payload": WsError(code=code, message=message, reply_to=None).to_json_dict(),
        }
        try:
            await websocket.send_text(json.dumps(envelope, separators=(",", ":")))
            await websocket.close(code=close_code, reason=message[:120])
        except Exception:
            log.debug("refusing a socket failed", exc_info=True)

    async def handle(self, websocket: WebSocket) -> None:
        access = access_of(websocket)
        params = websocket.query_params
        # Complete the handshake first: a browser only sees a close code after that.
        await websocket.accept()

        try:
            role = Role(params.get("role", ""))
        except ValueError:
            await self._refuse(websocket, ErrorCode.BAD_REQUEST, "role must be host or phone", WS_CLOSE_BAD_PARAMS)
            return
        if not access.local and not access.token_ok:
            await self._refuse(
                websocket,
                ErrorCode.UNAUTHORIZED,
                "This device has not joined the karaoke room. Scan the code on the karaoke screen again.",
                WS_CLOSE_UNAUTHORIZED,
            )
            return
        if role is Role.HOST and not (access.local or access.tv):
            await self._refuse(
                websocket,
                ErrorCode.FORBIDDEN,
                "Enable TV access on the PC and open the TV link to use this screen.",
                WS_CLOSE_FORBIDDEN,
            )
            return

        socket = ClientSocket(websocket, max_pending=self._max_pending)
        writer = asyncio.create_task(socket.writer(), name="ws-writer")
        self._sockets[socket] = writer
        conn: Connection | None = None
        try:
            conn = await self._hub.join(
                role=role,
                send=socket.send,
                close=socket.close,
                name=params.get("name"),
                client_id=params.get("clientId"),
                is_loopback=access.local,
            )
            log.info("%s %s joined (%s)", role.value, conn.client_id, access.client_ip)
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    break
                text = message.get("text")
                if text is None:
                    await self._hub.send_error(conn, ErrorCode.BAD_REQUEST, "only text messages are understood")
                    continue
                try:
                    data = json.loads(text)
                except ValueError:
                    await self._hub.send_error(conn, ErrorCode.BAD_REQUEST, "message is not valid JSON")
                    continue
                # Re-check the separate TV capability after revocation, including queued messages.
                if access.tv and not websocket.app.state.karaoke.access.evaluate(websocket.scope).tv:
                    break
                await self._hub.receive(conn, data)
        except (WebSocketDisconnect, RuntimeError):
            pass  # the peer vanished, or the hub closed this socket (replaced by a newer one)
        finally:
            if conn is not None:
                await self._hub.leave(conn)
                log.info("%s %s left", role.value, conn.client_id)
            await socket.close()
            try:
                await asyncio.wait_for(writer, timeout=5.0)
            except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                writer.cancel()
            self._sockets.pop(socket, None)

    async def close_all(self, code: int = WS_CLOSE_GOING_AWAY, reason: str = "The karaoke server is stopping.") -> None:
        """Server shutdown: close every socket (after its pending messages) and wait briefly."""
        writers = list(self._sockets.values())
        for socket in list(self._sockets):
            await socket.close(code, reason)
        if writers:
            await asyncio.wait(writers, timeout=3.0)
