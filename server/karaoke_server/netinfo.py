"""Which addresses belong to this machine, and which one phones should use.

Nothing here sends a packet: addresses are read from the network adapters, and the
"default route" lookup only asks the operating system which adapter it *would* use.
"""
from __future__ import annotations

import ipaddress
import logging
import socket
import threading
import time

log = logging.getLogger("karaoke.net")

_PRIVATE_NETS = tuple(ipaddress.ip_network(n) for n in ("192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12"))
_LINK_LOCAL = ipaddress.ip_network("169.254.0.0/16")


def normalize_ip(host: str | None) -> str | None:
    """Canonical text form of an IP address, or None when ``host`` is not one.

    Drops an IPv6 zone (``fe80::1%12``) and unwraps IPv4-mapped IPv6 (``::ffff:10.0.0.5``).
    """
    if not host:
        return None
    text = host.strip().strip("[]").split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return str(ip)


def is_loopback(host: str | None) -> bool:
    ip = normalize_ip(host)
    return ip is not None and ipaddress.ip_address(ip).is_loopback


def _adapter_addresses() -> set[str]:
    found: set[str] = set()
    try:
        import ifaddr

        for adapter in ifaddr.get_adapters():
            for entry in adapter.ips:
                raw = entry.ip[0] if isinstance(entry.ip, tuple) else entry.ip
                ip = normalize_ip(raw)
                if ip:
                    found.add(ip)
    except Exception:  # pragma: no cover - depends on the machine
        log.debug("reading network adapters failed", exc_info=True)
    if not found:  # fallback: whatever the host name resolves to
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None):
                ip = normalize_ip(str(info[4][0]))
                if ip:
                    found.add(ip)
        except OSError:
            log.debug("resolving the host name failed", exc_info=True)
    return found


def machine_addresses() -> set[str]:
    """Every address of this machine (IPv4 and IPv6), including loopback."""
    return _adapter_addresses() | {"127.0.0.1", "::1"}


def machine_ipv4_addresses() -> list[str]:
    """Non-loopback IPv4 addresses of this machine, sorted."""
    out = []
    for text in _adapter_addresses():
        ip = ipaddress.ip_address(text)
        if ip.version == 4 and not ip.is_loopback:
            out.append(ip)
    return [str(ip) for ip in sorted(out)]


def _default_route_ipv4() -> str | None:
    """The source address the OS would use to reach the outside. No packet is sent."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 9))  # TEST-NET-1: never routed anywhere
            return normalize_ip(sock.getsockname()[0])
    except OSError:
        return None


def pick_lan_ip(addresses: list[str], default_route: str | None = None) -> str:
    """The address phones should use: the default-route adapter if it is a home-network
    address, otherwise the first home-network address, otherwise anything that is not
    link-local, otherwise loopback."""

    def is_private(text: str) -> bool:
        ip = ipaddress.ip_address(text)
        return any(ip in net for net in _PRIVATE_NETS)

    if default_route and default_route in addresses and is_private(default_route):
        return default_route
    for text in addresses:
        if is_private(text):
            return text
    if default_route and default_route in addresses:
        return default_route
    for text in addresses:
        if ipaddress.ip_address(text) not in _LINK_LOCAL:
            return text
    return addresses[0] if addresses else "127.0.0.1"


def detect_lan_ip(override: str | None = None) -> str:
    if override:
        return normalize_ip(override) or override
    return pick_lan_ip(machine_ipv4_addresses(), _default_route_ipv4())


def machine_hostname() -> str:
    try:
        return socket.gethostname() or "localhost"
    except OSError:  # pragma: no cover
        return "localhost"


class LocalAddresses:
    """Answers "does this request come from the server's own machine?".

    The adapter list is cached and re-read at most every ``refresh_sec`` seconds, and
    straight away (rate-limited) when an unknown address shows up, so a new DHCP lease is
    picked up without a restart.
    """

    def __init__(self, *, extra: tuple[str, ...] = (), refresh_sec: float = 60.0, min_refresh_sec: float = 5.0) -> None:
        self._extra = {ip for ip in (normalize_ip(e) for e in extra) if ip}
        self._refresh_sec = refresh_sec
        self._min_refresh_sec = min_refresh_sec
        self._lock = threading.Lock()
        self._addresses: set[str] = set()
        self._read_at = 0.0
        self.refresh()

    def refresh(self) -> set[str]:
        addresses = machine_addresses() | self._extra
        with self._lock:
            self._addresses = addresses
            self._read_at = time.monotonic()
        return set(addresses)

    def snapshot(self) -> set[str]:
        if time.monotonic() - self._read_at > self._refresh_sec:
            self.refresh()
        return set(self._addresses)

    def is_local(self, host: str | None) -> bool:
        ip = normalize_ip(host)
        if ip is None:
            return False
        if ipaddress.ip_address(ip).is_loopback:
            return True
        age = time.monotonic() - self._read_at
        if age > self._refresh_sec:
            self.refresh()
        if ip in self._addresses:
            return True
        if age > self._min_refresh_sec:  # maybe a new lease: look once more
            return ip in self.refresh()
        return False
