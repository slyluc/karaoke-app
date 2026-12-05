"""The access rule from ``contracts/README.md`` section 3, as one ASGI middleware.

- *Local* = the request comes from loopback or from one of this machine's own addresses.
  Local requests need no token.
- Every other request to ``/api/*``, ``/media/*`` or ``/ws`` needs the room token
  (``X-Karaoke-Token`` header or ``?t=``): otherwise 401, or WebSocket close code 4401.
- On the plain-HTTP listener a non-local client gets only the certificate setup page
  and the CA download.

Two extra checks protect the "local needs no token" rule against web pages the host
happens to have open in the same browser:

- the ``Host`` header must be a name or address of this machine (stops DNS rebinding);
- a state-changing request or WebSocket handshake that carries an ``Origin`` header must
  come from a page served by this machine (stops cross-site requests).
"""
from __future__ import annotations

import secrets
from http.cookies import SimpleCookie
from dataclasses import dataclass
from typing import Any, Callable, Iterable
from urllib.parse import parse_qs, urlsplit

from karaoke_contracts import ErrorCode
from starlette.requests import HTTPConnection
from starlette.responses import RedirectResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .errors import ApiException, error_response
from .netinfo import LocalAddresses, normalize_ip

TOKEN_HEADER = "x-karaoke-token"
TOKEN_QUERY = "t"
SCOPE_KEY = "karaoke.access"

# What a non-local client may fetch from the plain-HTTP listener.
PLAIN_OPEN_PATHS = frozenset({"/setup", "/setup/", "/ca.pem", "/ca.crt"})
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

WS_CLOSE_BAD_PARAMS = 4400
WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_FORBIDDEN = 4403


def new_room_token() -> str:
    return secrets.token_urlsafe(16)


def is_protected(path: str) -> bool:
    return path == "/ws" or path.startswith("/api/") or path.startswith("/media/") or path in ("/api", "/media")


def host_name(value: str | None) -> str | None:
    """The host part of a ``Host`` header or URL authority, lower-case, without port."""
    if not value:
        return None
    value = value.strip().lower()
    if value.startswith("["):  # [::1]:8080
        end = value.find("]")
        return value[1:end] if end > 0 else None
    name, sep, port = value.rpartition(":")
    if sep and port.isdigit():
        return name or None
    return value


@dataclass(frozen=True)
class Access:
    """What the middleware worked out about one request; handlers read it from the scope."""

    local: bool
    secure: bool  # arrived on the HTTPS listener
    token_ok: bool
    client_ip: str | None
    tv: bool = False


def access_of(connection: HTTPConnection) -> Access:
    access = connection.scope.get(SCOPE_KEY)
    if access is None:  # the middleware is always installed; be safe if it is not
        return Access(local=False, secure=False, token_ok=False, client_ip=None)
    return access


def require_local(connection: HTTPConnection) -> None:
    if not access_of(connection).local:
        raise ApiException(
            403, ErrorCode.FORBIDDEN, "That can only be done on the karaoke computer itself, not from a phone."
        )


class AccessControl:
    def __init__(
        self,
        *,
        token: str,
        local_addresses: LocalAddresses,
        host_names: Callable[[], Iterable[str]],
        cors_origins: Iterable[str] = (),
    ) -> None:
        self.tv_code: str | None = None
        self.tv_attempts: list[float] = []
        self.tv_token: str | None = None
        self.token = token
        self.local_addresses = local_addresses
        self._host_names = host_names
        self._cors_origins = {origin.rstrip("/").lower() for origin in cors_origins}

    # ------------------------------------------------------------------ checks

    def token_matches(self, candidate: str | None) -> bool:
        return bool(candidate) and secrets.compare_digest(candidate.encode(), self.token.encode())

    def _scope_token(self, scope: Scope) -> str | None:
        for name, value in scope.get("headers", ()):
            if name == TOKEN_HEADER.encode():
                return value.decode("latin-1")
        query = parse_qs(scope.get("query_string", b"").decode("latin-1"))
        values = query.get(TOKEN_QUERY)
        return values[0] if values else None

    def tv_matches(self, candidate: str | None) -> bool:
        return bool(self.tv_token and candidate) and secrets.compare_digest(candidate.encode(), self.tv_token.encode())

    def evaluate(self, scope: Scope) -> Access:
        client = scope.get("client")
        client_ip = normalize_ip(client[0]) if client else None
        local = self.local_addresses.is_local(client_ip)
        secure = scope.get("scheme") in ("https", "wss")
        candidate = self._scope_token(scope)
        cookies = SimpleCookie()
        try:
            cookies.load(_header(scope, b"cookie") or "")
        except Exception:
            pass
        cookie = cookies.get("karaoke_tv")
        tv = self.tv_matches(candidate) or self.tv_matches(cookie.value if cookie else None)
        return Access(local=local, secure=secure, token_ok=tv or self.token_matches(candidate), client_ip=client_ip, tv=tv)

    def known_host(self, name: str | None) -> bool:
        """Is ``name`` (from a Host or Origin header) a name or address of this machine?"""
        if not name:
            return False
        if name in ("localhost", "127.0.0.1", "::1"):
            return True
        ip = normalize_ip(name)
        if ip is not None:
            return self.local_addresses.is_local(ip) or ip in {normalize_ip(h) for h in self._host_names()}
        return name in {h.lower() for h in self._host_names()}

    def origin_allowed(self, origin: str | None) -> bool:
        if origin is None:
            return True  # not sent by a browser page (curl, apps) or a same-origin GET
        origin = origin.strip().lower()
        if origin.rstrip("/") in self._cors_origins:
            return True
        if origin == "null":
            return False
        try:
            parts = urlsplit(origin)
        except ValueError:
            return False
        return parts.scheme in ("http", "https") and self.known_host(parts.hostname)


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", ()):
        if key == name:
            return value.decode("latin-1")
    return None


class AccessMiddleware:
    def __init__(self, app: ASGIApp, control: AccessControl) -> None:
        self.app = app
        self.control = control

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        control = self.control
        access = control.evaluate(scope)
        scope[SCOPE_KEY] = access
        path: str = scope["path"]
        is_ws = scope["type"] == "websocket"
        method = "GET" if is_ws else scope.get("method", "GET")
        protected = is_protected(path)

        async def refuse(status: int, code: ErrorCode, message: str) -> None:
            if is_ws:
                # Refusing before the handshake completes: the client sees a failed connection.
                await receive()
                await send({"type": "websocket.close", "code": 1008, "reason": message[:120]})
                return
            await error_response(status, code, message)(scope, receive, send)

        # Pairing is public, but only accepts this server's Host/Origin.
        if path in ("/tv", "/tv/") and not is_ws:
            if not control.known_host(host_name(_header(scope, b"host"))) or not control.origin_allowed(_header(scope, b"origin")):
                await refuse(403, ErrorCode.FORBIDDEN, "Open the TV address shown on the PC.")
                return
            await self.app(scope, receive, self._with_headers(send, path))
            return

        # 1. Plain HTTP from another device: setup or TV pairing until authorised.
        if not access.secure and not access.local and not access.tv:
            if not is_ws and path in PLAIN_OPEN_PATHS and method in ("GET", "HEAD"):
                await self.app(scope, receive, self._with_headers(send, path))
                return
            if not is_ws and not protected and method in ("GET", "HEAD"):
                await RedirectResponse("/tv" if path == "/" else "/setup", status_code=302)(scope, receive, send)
                return
            await refuse(
                403,
                ErrorCode.FORBIDDEN,
                "This address only shows the phone setup page. Use the secure karaoke link from the setup page instead.",
            )
            return

        if protected:
            # 2. The Host header must name this machine.
            if not control.known_host(host_name(_header(scope, b"host"))):
                await refuse(403, ErrorCode.FORBIDDEN, "This web address is not one the karaoke computer answers to.")
                return
            # 3. Pages from elsewhere may not change anything or open the live connection.
            if (is_ws or method not in SAFE_METHODS) and not control.origin_allowed(_header(scope, b"origin")):
                await refuse(403, ErrorCode.FORBIDDEN, "Requests from other websites are not accepted.")
                return
            # 4. Other devices need the room token. (For /ws the endpoint answers, so that it
            #    can complete the handshake and close with code 4401.)
            if not access.local and not access.token_ok and not is_ws:
                await refuse(
                    401,
                    ErrorCode.UNAUTHORIZED,
                    "This device has not joined the karaoke room. Scan the code on the karaoke screen again.",
                )
                return

        async def tv_headers(message: Message) -> None:
            if message["type"] == "http.response.start" and access.tv and control.tv_token:
                message = {**message, "headers": [*message.get("headers", []),
                    (b"set-cookie", f"karaoke_tv={control.tv_token}; Path=/; HttpOnly; SameSite=Strict".encode()),
                    (b"cache-control", b"no-store")]}
            await send(message)

        await self.app(scope, receive, self._with_headers(tv_headers, path) if not is_ws else send)

    @staticmethod
    def _with_headers(send: Send, path: str) -> Send:
        no_store = path.startswith("/api/")

        async def wrapped(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers: list[Any] = list(message.get("headers", []))
                present = {key.lower() for key, _ in headers}
                if b"referrer-policy" not in present:
                    headers.append((b"referrer-policy", b"no-referrer"))
                if b"x-content-type-options" not in present:
                    headers.append((b"x-content-type-options", b"nosniff"))
                if no_store and b"cache-control" not in present:
                    headers.append((b"cache-control", b"no-store"))
                message = {**message, "headers": headers}
            await send(message)

        return wrapped
