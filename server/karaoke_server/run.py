"""Start command: both listeners in one process.

    HTTPS on 8443  everything, for phones (and for the host by its LAN address)
    HTTP  on 8080  the whole app for this computer (http://localhost:8080/ is a secure
                   context without any certificate), and only the certificate setup
                   page for every other device

The two listeners serve the same app object. The app's start-up and shutdown are run here
once, around both of them.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import errno
import logging
import re
import signal
import socket
import ssl
import sys
from typing import Any, Iterator

import uvicorn

from . import __version__
from .app import create_app
from .certs import CertificateSet
from .config import Config, ConfigError
from .netinfo import is_loopback, machine_ipv4_addresses
from .state import ServerState

log = logging.getLogger("karaoke.server")

ADDRESS_CHECK_SEC = 30.0
WS_PING_SEC = 10.0
WS_MAX_MESSAGE_BYTES = 1024 * 1024


class _Server(uvicorn.Server):
    """uvicorn's server without its own signal handling: two servers share one process here."""

    @contextlib.contextmanager
    def capture_signals(self) -> Iterator[None]:
        yield


class StartupError(Exception):
    """Something the person starting the server can fix. The message is printed as it is."""


class RedactToken(logging.Filter):
    """Keeps the room token out of the log: ``?t=abc`` becomes ``?t=***`` in every message."""

    _pattern = re.compile(r"""([?&]t=)[^&\s"']+""")

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:
            return True
        redacted = self._pattern.sub(lambda match: match.group(1) + "***", message)
        if redacted != message:
            record.msg, record.args = redacted, ()
        return True


def bind_listener(host: str, port: int, what: str, env_name: str) -> socket.socket:
    """Open a listening socket that no second server can share."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32":
            # On Windows SO_REUSEADDR would let two programs listen on the same port at once.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:  # pragma: no cover - the app targets Windows
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
    except OSError as exc:
        sock.close()
        if exc.errno in (errno.EADDRINUSE, 10048):
            reason = "it is already in use. Is the karaoke server already running in another window?"
        elif exc.errno in (errno.EACCES, 10013):
            reason = "Windows refused it: another program is using it, or Windows has reserved it."
        else:
            reason = f"Windows refused it ({exc.strerror or exc})."
        raise StartupError(
            f"Cannot open port {port} for {what}: {reason}\n"
            f"Close the other program, or choose another port with {env_name}."
        ) from None
    sock.set_inheritable(False)
    return sock


def bind_listeners(host: str, port: int, what: str, env_name: str) -> list[socket.socket]:
    """The listening socket(s) for one port.

    With the usual IPv4 bind, a second socket on the IPv6 loopback address is added, because
    "localhost" means ``::1`` first on Windows and a browser would otherwise wait for that
    attempt to fail on every new connection. It is loopback only, never the LAN.
    """
    sockets = [bind_listener(host, port, what, env_name)]
    if ":" not in host:
        try:
            sockets.append(bind_listener("::1", port, what, env_name))
        except (StartupError, OSError):
            log.debug("no IPv6 loopback listener on port %s", port)
    return sockets


def make_ssl_context(certificates: CertificateSet) -> ssl.SSLContext:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.set_alpn_protocols(["http/1.1"])
    context.load_cert_chain(str(certificates.leaf_cert), str(certificates.leaf_key))
    return context


def banner(state: ServerState) -> str:
    config = state.config
    lines = [
        "",
        "Karaoke server is running.",
        "",
        f"  On this computer:      http://localhost:{config.http_port}/",
    ]
    if is_loopback(config.bind_host):
        lines.append("  Phones:                cannot connect (KARAOKE_BIND_HOST limits the server to this computer)")
    else:
        lines += [
            f"  Phones, first time:    {state.setup_url()}",
            f"  Phones, to join:       {state.join_url()}",
            "                         (both are shown as QR codes on the karaoke screen)",
        ]
    lines += ["", "Press Ctrl+C to stop.", ""]
    return "\n".join(lines)


async def _watch_addresses(state: ServerState, context: ssl.SSLContext) -> None:
    """Re-issue the server certificate when this machine's addresses change (a new DHCP
    lease, another Wi-Fi). The CA stays, so phones notice nothing but the new address."""
    known = set(state.certificate_addresses())
    while True:
        await asyncio.sleep(ADDRESS_CHECK_SEC)
        try:
            current = set(await asyncio.to_thread(machine_ipv4_addresses))
            if current == known:
                continue
            known = current
            state.forget_lan_ip()
            certificates = await asyncio.to_thread(state.certificates, True)
            if certificates.leaf_issued:
                context.load_cert_chain(str(certificates.leaf_cert), str(certificates.leaf_key))
            log.info("network addresses changed; phones now reach this computer at %s", state.lan_ip())
        except Exception:
            log.warning("checking the network addresses failed", exc_info=True)


async def serve(config: Config) -> int:
    """Run until Ctrl+C (or Ctrl+Break / SIGTERM). Returns the process exit code."""
    loop = asyncio.get_running_loop()
    if sys.platform == "win32" and not isinstance(loop, asyncio.ProactorEventLoop):
        raise StartupError("The server needs the Windows Proactor event loop (the default) to start the pipeline.")

    app = create_app(config)
    state: ServerState = app.state.karaoke

    config.ensure_directories()
    certificates = await asyncio.to_thread(state.certificates)
    if certificates.ca_created:
        log.warning("A new certificate authority was created: every phone needs the setup page once.")
    context = make_ssl_context(certificates)

    https_sockets = bind_listeners(config.bind_host, config.https_port, "the secure karaoke address", "KARAOKE_HTTPS_PORT")
    try:
        http_sockets = bind_listeners(config.bind_host, config.http_port, "the setup page", "KARAOKE_HTTP_PORT")
    except StartupError:
        for sock in https_sockets:
            sock.close()
        raise

    common: dict[str, Any] = dict(
        lifespan="off",  # run once below, around both listeners
        log_config=None,
        access_log=False,  # request lines would put the room token (?t=) in the log
        proxy_headers=False,  # the access rule depends on the real peer address
        server_header=False,
        ws_ping_interval=WS_PING_SEC,
        ws_ping_timeout=WS_PING_SEC,
        ws_max_size=WS_MAX_MESSAGE_BYTES,
        timeout_keep_alive=15,
        timeout_graceful_shutdown=5,
    )
    https_server = _Server(uvicorn.Config(app, ssl_context_factory=lambda _config, _default: context, **common))
    http_server = _Server(uvicorn.Config(app, **common))

    stop = asyncio.Event()

    def on_signal(signum: int, _frame: Any) -> None:
        if stop.is_set():
            raise KeyboardInterrupt  # a second Ctrl+C: stop waiting
        loop.call_soon_threadsafe(stop.set)

    handled = [signal.SIGINT, signal.SIGTERM]
    if hasattr(signal, "SIGBREAK"):
        handled.append(signal.SIGBREAK)
    previous = {sig: signal.signal(sig, on_signal) for sig in handled}

    exit_code = 0
    try:
        async with app.router.lifespan_context(app):
            tasks = [
                asyncio.create_task(https_server.serve(sockets=https_sockets), name="https-listener"),
                asyncio.create_task(http_server.serve(sockets=http_sockets), name="http-listener"),
            ]
            while not (https_server.started and http_server.started) and not any(t.done() for t in tasks):
                await asyncio.sleep(0.02)
            if not any(t.done() for t in tasks):
                print(banner(state), flush=True)
            watcher = asyncio.create_task(_watch_addresses(state, context), name="address-watcher")
            stopper = asyncio.create_task(stop.wait())
            await asyncio.wait([stopper, *tasks], return_when=asyncio.FIRST_COMPLETED)

            if not stop.is_set():  # a listener ended on its own
                exit_code = 1
                for task in tasks:
                    if task.done() and not task.cancelled() and task.exception() is not None:
                        log.error("a listener stopped unexpectedly", exc_info=task.exception())
            log.info("stopping")
            for task in (watcher, stopper):
                task.cancel()
            # Close the sockets ourselves first, so uvicorn does not wait for phones to hang up.
            await state.realtime.close_all()
            https_server.should_exit = http_server.should_exit = True
            await asyncio.gather(*tasks, watcher, stopper, return_exceptions=True)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        for sock in (*https_sockets, *http_sockets):
            with contextlib.suppress(OSError):
                sock.close()
    log.info("stopped")
    return exit_code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="karaoke-server",
        description="Local karaoke server: API, WebSocket hub, job queue, HTTPS for phones and the two web pages.",
        epilog="All settings are KARAOKE_* environment variables; see server/README.md.",
    )
    parser.add_argument("--version", action="version", version=f"karaoke-server {__version__}")
    parser.add_argument("--verbose", action="store_true", help="show debug messages")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    for handler in logging.getLogger().handlers:
        handler.addFilter(RedactToken())
    if not args.verbose:
        logging.getLogger("uvicorn").setLevel(logging.WARNING)  # its per-connection lines are noise here
    for stream in (sys.stdout, sys.stderr):
        with contextlib.suppress(Exception):
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]

    try:
        config = Config.from_env()
        return asyncio.run(serve(config))
    except (ConfigError, StartupError) as exc:
        print(f"\nThe karaoke server could not start.\n{exc}\n", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 0
