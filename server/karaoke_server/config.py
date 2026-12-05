"""Server configuration: defaults, plus overrides from ``KARAOKE_*`` environment variables.

Every setting is documented in ``server/README.md``. Tests build a ``Config`` directly.
"""
from __future__ import annotations

import json
import os
import shlex
import shutil
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Mapping

# server/karaoke_server/config.py -> server/ -> project root
SERVER_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = SERVER_DIR.parent

DEFAULT_HTTPS_PORT = 8443
DEFAULT_HTTP_PORT = 8080


class ConfigError(ValueError):
    """A setting has a value that cannot be used. The message is shown to the person starting the server."""


def split_command(text: str) -> tuple[str, ...]:
    """Turn a command line from configuration into an argument list.

    Accepts a JSON array (``["python", "-m", "x"]``) or an ordinary command line. Quotes
    group words, and backslashes are kept as they are so Windows paths survive.
    """
    text = text.strip()
    if not text:
        raise ConfigError("The pipeline command is empty.")
    if text.startswith("["):
        try:
            parts = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ConfigError(f"The pipeline command looks like a JSON list but cannot be read: {exc}") from None
        if not isinstance(parts, list) or not parts or not all(isinstance(p, str) and p for p in parts):
            raise ConfigError("The pipeline command must be a JSON list of non-empty strings.")
        return tuple(parts)
    try:
        tokens = shlex.split(text, posix=False)
    except ValueError as exc:
        raise ConfigError(f"The pipeline command cannot be read: {exc}") from None
    cleaned = []
    for token in tokens:
        if len(token) >= 2 and token[0] == token[-1] and token[0] in "\"'":
            token = token[1:-1]
        cleaned.append(token)
    if not cleaned:
        raise ConfigError("The pipeline command is empty.")
    return tuple(cleaned)


def default_pipeline_command(project_root: Path) -> tuple[str, ...]:
    """The real pipeline from the contract: ``uv run --project pipeline python -m karaoke_pipeline``."""
    uv = shutil.which("uv") or "uv"
    return (uv, "run", "--project", str(project_root / "pipeline"), "python", "-m", "karaoke_pipeline")


@dataclass(frozen=True)
class Config:
    project_root: Path = PROJECT_ROOT
    data_dir: Path = PROJECT_ROOT / "data"

    # Pipeline
    pipeline_cmd: tuple[str, ...] = ()
    pipeline_cwd: Path | None = None
    pipeline_env: Mapping[str, str] = field(default_factory=dict)  # added to the pipeline's environment
    job_idle_timeout_sec: float = 20 * 60  # no output for this long = hung
    job_exit_grace_sec: float = 30.0  # time allowed between the terminal event and the process exiting
    min_free_disk_gb: float = 2.0
    work_retention_days: float = 7.0  # how long the files of a failed or cancelled job are kept for a retry
    hold_poll_sec: float = 1.0
    run_doctor: bool = True
    doctor_timeout_sec: float = 180.0
    doctor_refresh_sec: float = 300.0

    # Listeners
    bind_host: str = "0.0.0.0"
    https_port: int = DEFAULT_HTTPS_PORT
    http_port: int = DEFAULT_HTTP_PORT
    lan_ip_override: str | None = None
    extra_hosts: tuple[str, ...] = ()  # extra names this server may be reached by (also put in the certificate)
    cors_origins: tuple[str, ...] = ()

    # Frontends
    player_dist: Path = PROJECT_ROOT / "web" / "player" / "dist"
    mobile_dist: Path = PROJECT_ROOT / "web" / "mobile" / "dist"

    # Limits
    max_upload_mb: int = 1024
    max_mics: int = 4
    ws_max_pending: int = 2000  # messages queued for one slow client before it is dropped

    def __post_init__(self) -> None:
        if not self.pipeline_cmd:
            object.__setattr__(self, "pipeline_cmd", default_pipeline_command(self.project_root))
        if self.pipeline_cwd is None:
            object.__setattr__(self, "pipeline_cwd", self.project_root)

    # ------------------------------------------------------------------ derived paths

    @property
    def library_dir(self) -> Path:
        return self.data_dir / "library"

    @property
    def uploads_dir(self) -> Path:
        return self.data_dir / "uploads"

    @property
    def certs_dir(self) -> Path:
        return self.data_dir / "certs"

    @property
    def models_dir(self) -> Path:
        return self.data_dir / "models"

    @property
    def logs_dir(self) -> Path:
        return self.data_dir / "logs"

    @property
    def db_path(self) -> Path:
        return self.data_dir / "karaoke.db"

    def ensure_directories(self) -> None:
        for path in (self.data_dir, self.library_dir, self.uploads_dir, self.certs_dir, self.models_dir, self.logs_dir):
            path.mkdir(parents=True, exist_ok=True)

    def with_changes(self, **changes: Any) -> "Config":
        return replace(self, **changes)

    # ------------------------------------------------------------------ environment

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Config":
        env = os.environ if env is None else env
        values: dict[str, Any] = {}

        def text(name: str) -> str | None:
            value = env.get(name, "").strip()
            return value or None

        def number(name: str, kind: type, minimum: float | None = None) -> Any:
            raw = text(name)
            if raw is None:
                return None
            try:
                value = kind(raw)
            except ValueError:
                raise ConfigError(f"{name} must be a number, but it is {raw!r}.") from None
            if minimum is not None and value < minimum:
                raise ConfigError(f"{name} must be at least {minimum}, but it is {raw!r}.")
            return value

        def names(name: str) -> tuple[str, ...] | None:
            raw = text(name)
            if raw is None:
                return None
            return tuple(part.strip() for part in raw.split(",") if part.strip())

        if (value := text("KARAOKE_DATA_DIR")) is not None:
            values["data_dir"] = Path(value).expanduser().resolve()
        if (value := text("KARAOKE_PIPELINE_CMD")) is not None:
            values["pipeline_cmd"] = split_command(value)
        if (value := text("KARAOKE_LAN_IP")) is not None:
            values["lan_ip_override"] = value
        if (value := text("KARAOKE_BIND_HOST")) is not None:
            values["bind_host"] = value
        if (value := text("KARAOKE_PLAYER_DIST")) is not None:
            values["player_dist"] = Path(value).expanduser().resolve()
        if (value := text("KARAOKE_MOBILE_DIST")) is not None:
            values["mobile_dist"] = Path(value).expanduser().resolve()
        if (value := names("KARAOKE_EXTRA_HOSTS")) is not None:
            values["extra_hosts"] = tuple(v.lower() for v in value)
        if (value := names("KARAOKE_CORS_ORIGINS")) is not None:
            values["cors_origins"] = value

        for env_name, attr, kind, minimum in (
            ("KARAOKE_HTTPS_PORT", "https_port", int, 1),
            ("KARAOKE_HTTP_PORT", "http_port", int, 1),
            ("KARAOKE_JOB_IDLE_TIMEOUT_SEC", "job_idle_timeout_sec", float, 1),
            ("KARAOKE_MIN_FREE_DISK_GB", "min_free_disk_gb", float, 0),
            ("KARAOKE_MAX_UPLOAD_MB", "max_upload_mb", int, 1),
            ("KARAOKE_WORK_RETENTION_DAYS", "work_retention_days", float, 0),
        ):
            if (value := number(env_name, kind, minimum)) is not None:
                values[attr] = value

        config = cls(**values)
        if config.https_port == config.http_port:
            raise ConfigError("KARAOKE_HTTPS_PORT and KARAOKE_HTTP_PORT must be different.")
        return config
