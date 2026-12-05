"""Everything one running server shares between its request handlers."""
from __future__ import annotations

import logging
import shutil
import time
from typing import TYPE_CHECKING

from karaoke_contracts import Health, SessionInfo, Settings

from . import __version__
from .access import AccessControl, new_room_token
from .certs import CertificateSet, ensure_certificates
from .config import Config
from .db import Database
from .netinfo import LocalAddresses, detect_lan_ip, machine_hostname, machine_ipv4_addresses, normalize_ip
from .pipeline_cmd import PipelineDoctor

if TYPE_CHECKING:  # filled in by later start-up steps
    from karaoke_contracts.hub import Hub

    from .jobs import JobRunner
    from .library import Library
    from .realtime import Realtime
    from .uploads import UploadStore

log = logging.getLogger("karaoke.server")

_LAN_IP_CACHE_SEC = 10.0


class ServerState:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.token = new_room_token()  # new at every start
        self.hostname = machine_hostname()
        self.local_addresses = LocalAddresses()
        self.access = AccessControl(
            token=self.token,
            local_addresses=self.local_addresses,
            host_names=self.host_names,
            cors_origins=config.cors_origins,
        )
        self._lan_ip: str | None = None
        self._lan_ip_at = 0.0
        self._certificates: CertificateSet | None = None
        self.stopped = False

        # Created at start-up (they need the data directory or the running event loop).
        self.db: Database = None  # type: ignore[assignment]
        self.settings: Settings = Settings()
        self.doctor: PipelineDoctor = None  # type: ignore[assignment]
        self.library: "Library" = None  # type: ignore[assignment]
        self.uploads: "UploadStore" = None  # type: ignore[assignment]
        self.hub: "Hub" = None  # type: ignore[assignment]
        self.jobs: "JobRunner" = None  # type: ignore[assignment]
        self.realtime: "Realtime" = None  # type: ignore[assignment]

    # ------------------------------------------------------------------ addresses

    def lan_ip(self) -> str:
        """The address phones use to reach this machine (re-detected every few seconds)."""
        now = time.monotonic()
        if self._lan_ip is None or now - self._lan_ip_at > _LAN_IP_CACHE_SEC:
            self._lan_ip = detect_lan_ip(self.config.lan_ip_override)
            self._lan_ip_at = now
            if self.hub is not None:
                self.hub.lan_ip = self._lan_ip
        return self._lan_ip

    def forget_lan_ip(self) -> None:
        """Called when the machine's addresses changed: detect again at the next use."""
        self._lan_ip = None
        self.local_addresses.refresh()

    @staticmethod
    def _url_host(ip: str) -> str:
        return f"[{ip}]" if ":" in ip else ip

    def join_url(self) -> str:
        """What the join QR code contains: the phone page with the room token."""
        return f"https://{self._url_host(self.lan_ip())}:{self.config.https_port}/m/?t={self.token}"

    def setup_url(self) -> str:
        """The certificate setup page on the plain listener. The token lets that page link on to the join URL."""
        return f"http://{self._url_host(self.lan_ip())}:{self.config.http_port}/setup?t={self.token}"

    def session_info(self) -> SessionInfo:
        from .setup_page import qr_svg

        join_url, setup_url = self.join_url(), self.setup_url()
        return SessionInfo(
            join_url=join_url,
            setup_url=setup_url,
            join_qr_svg=qr_svg(join_url),
            setup_qr_svg=qr_svg(setup_url),
            lan_ip=self.lan_ip(),
            port=self.config.https_port,
            setup_port=self.config.http_port,
            token=self.token,
        )

    # ------------------------------------------------------------------ certificates

    def certificate_addresses(self) -> list[str]:
        """Every IPv4 address the server certificate must cover."""
        addresses = machine_ipv4_addresses()
        override = normalize_ip(self.config.lan_ip_override)
        if override and override not in addresses and ":" not in override:
            addresses.append(override)
        return addresses

    def certificates(self, refresh: bool = False) -> CertificateSet:
        """The CA and server certificate, created or re-issued as needed.

        This reads files and may generate keys: call it from a worker thread.
        """
        if self._certificates is None or refresh:
            self._certificates = ensure_certificates(
                self.config.certs_dir,
                hostname=self.hostname,
                ipv4_addresses=self.certificate_addresses(),
                extra_hosts=self.config.extra_hosts,
            )
        return self._certificates

    def host_names(self) -> list[str]:
        """Names (besides its own IP addresses) this server answers to."""
        host = self.hostname.lower()
        names = [host, f"{host}.local", *self.config.extra_hosts]
        if self.config.lan_ip_override:
            names.append(self.config.lan_ip_override)
        return names

    # ------------------------------------------------------------------ settings and health

    def save_settings(self, settings: Settings) -> Settings:
        self.db.save_settings(settings)
        self.settings = settings
        if self.jobs is not None:
            self.jobs.wake()  # the "hold while playing" switch may have changed
        return settings

    def disk_free_gb(self) -> float:
        try:
            free = shutil.disk_usage(self.config.data_dir).free
        except OSError:
            log.warning("could not read free disk space", exc_info=True)
            return 0.0
        return round(free / 1024**3, 1)

    def health(self) -> Health:
        self.doctor.refresh_if_stale()
        pipeline = self.doctor.health()
        disk = self.disk_free_gb()
        healthy = pipeline.ok and disk >= self.config.min_free_disk_gb
        return Health(
            status="ok" if healthy else "degraded",
            server_version=__version__,
            gpu=self.doctor.gpu(),
            disk_free_gb=disk,
            pipeline=pipeline,
        )
