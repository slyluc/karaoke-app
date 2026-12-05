"""Shared test tools.

- ``Harness`` starts the real app (lifespan included) on a temporary data directory whose
  path contains a space, with ``karaoke_contracts.fake_pipeline`` as the pipeline.
- Clients differ only in the address they appear to come from and in the listener they
  use: ``https://`` is the TLS listener (8443), ``http://`` the plain one (8080).
- Every REST response that passes through a ``CheckedClient`` is validated against the
  contract model for its route, so no test can receive an off-contract body unnoticed.
"""
from __future__ import annotations

import json
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Callable, Iterator

import pytest
from karaoke_contracts import models as m
from karaoke_contracts.paths import DEMO_TRACK_ID, FIXTURES_DIR
from starlette.testclient import TestClient

from karaoke_server.app import create_app
from karaoke_server.config import Config
from karaoke_server.state import ServerState

FAKE_PIPELINE = (sys.executable, "-m", "karaoke_contracts.fake_pipeline")
HELPERS_DIR = Path(__file__).resolve().parent / "helpers"

LOCAL_ADDR = ("127.0.0.1", 51000)
# TEST-NET addresses: guaranteed not to belong to this machine.
PHONE_ADDR = ("198.51.100.50", 40000)
PHONE2_ADDR = ("198.51.100.51", 40001)
PHONE3_ADDR = ("198.51.100.52", 40002)

HTTPS = "https://localhost:8443"
HTTP = "http://localhost:8080"

# (methods, path pattern, model for a 2xx body; None = the body must be exactly {})
REST_CONTRACT: list[tuple[str, str, type[m.Model] | None]] = [
    ("POST", r"/api/uploads", m.UploadResponse),
    ("POST", r"/api/jobs", m.CreateJobResponse),
    ("GET", r"/api/jobs", m.JobList),
    ("GET|DELETE", r"/api/jobs/[^/]+", m.Job),
    ("POST", r"/api/jobs/[^/]+/retry", m.CreateJobResponse),
    ("GET", r"/api/tracks", m.TrackList),
    ("GET", r"/api/tracks/[^/]+", m.Track),
    ("PUT", r"/api/tracks/[^/]+/lyrics", m.Track),
    ("POST", r"/api/tracks/[^/]+/realign", m.CreateJobResponse),
    ("DELETE", r"/api/tracks/[^/]+", None),
    ("GET", r"/api/session", m.SessionInfo),
    ("GET|PUT", r"/api/settings", m.Settings),
    ("GET", r"/api/health", m.Health),
]

validated_responses = {"ok": 0, "error": 0}


def check_contract(method: str, path: str, response: Any) -> None:
    """Assert that a response body is exactly what the contract says for this route."""
    status = response.status_code
    is_api = path.startswith("/api/") or path.startswith("/media/")
    if status >= 400:
        if not is_api and "json" not in response.headers.get("content-type", ""):
            return
        body = response.json()
        parsed = m.ApiError.model_validate(body)
        assert parsed.to_json_dict() == body, f"{method} {path}: error body is not in canonical wire form"
        assert parsed.error.message.strip(), f"{method} {path}: error has no message"
        validated_responses["error"] += 1
        return
    if not path.startswith("/api/") or status in (301, 302, 304, 307, 308) or method == "HEAD":
        return
    for methods, pattern, model in REST_CONTRACT:
        if method in methods.split("|") and re.fullmatch(pattern, path):
            body = response.json()
            if model is None:
                assert body == {}, f"{method} {path}: expected an empty object"
            else:
                parsed = model.model_validate(body)
                assert parsed.to_json_dict() == body, f"{method} {path}: body is not in canonical wire form"
            validated_responses["ok"] += 1
            return
    raise AssertionError(f"{method} {path} answered {status} but is not in the REST contract table")


class CheckedClient(TestClient):
    """A TestClient that validates every REST response against the contract."""

    def request(self, method: str, url: Any, *args: Any, **kwargs: Any) -> Any:  # type: ignore[override]
        response = super().request(method, url, *args, **kwargs)
        check_contract(method.upper(), response.request.url.path, response)
        return response


def base_config(tmp_path: Path, **overrides: Any) -> Config:
    values: dict[str, Any] = dict(
        data_dir=tmp_path / "data dir",  # a space, like the real project path
        pipeline_cmd=FAKE_PIPELINE,
        pipeline_env={"KARAOKE_FAKE_STEP_SEC": "0"},
        run_doctor=False,
        min_free_disk_gb=0.0,
        player_dist=tmp_path / "no player" / "dist",
        mobile_dist=tmp_path / "no mobile" / "dist",
        hold_poll_sec=0.05,
        job_exit_grace_sec=10.0,
    )
    values.update(overrides)
    return Config(**values)


class Spy:
    """A hub member without a socket: records every envelope the hub delivers to it."""

    def __init__(self) -> None:
        self.inbox: list[dict[str, Any]] = []
        self.conn: Any = None

    async def send(self, envelope: dict[str, Any]) -> None:
        self.inbox.append(envelope)

    def of(self, type_: str) -> list[dict[str, Any]]:
        return [env for env in list(self.inbox) if env["type"] == type_]

    def types(self) -> list[str]:
        return [env["type"] for env in list(self.inbox)]

    def wait_for(self, type_: str, count: int = 1, timeout: float = 20.0) -> list[dict[str, Any]]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            found = self.of(type_)
            if len(found) >= count:
                return found
            time.sleep(0.02)
        raise AssertionError(f"expected {count} x {type_}, got {self.types()}")


class Harness:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.app: Any = None
        self.local: CheckedClient = None  # type: ignore[assignment]
        self._extra: list[CheckedClient] = []

    # ------------------------------------------------------------------ lifecycle

    def start(self) -> "Harness":
        self.app = create_app(self.config)
        self.local = CheckedClient(self.app, base_url=HTTPS, client=LOCAL_ADDR)
        self.local.__enter__()
        return self

    def stop(self) -> None:
        if self.local is not None:
            self.local.__exit__(None, None, None)
            self.local = None  # type: ignore[assignment]
        self._extra.clear()

    def restart(self) -> "Harness":
        """Stop and start again on the same data directory (a new room token, like a real restart)."""
        self.stop()
        return self.start()

    # ------------------------------------------------------------------ access

    @property
    def state(self) -> ServerState:
        return self.app.state.karaoke

    @property
    def token(self) -> str:
        return self.state.token

    def client(
        self,
        addr: tuple[str, int] = PHONE_ADDR,
        *,
        base_url: str = HTTPS,
        token: str | None = None,
        raise_server_exceptions: bool = True,
        follow_redirects: bool = False,
    ) -> CheckedClient:
        """Another client on the same running app, appearing to come from ``addr``."""
        headers = {"X-Karaoke-Token": token} if token else None
        client = CheckedClient(
            self.app,
            base_url=base_url,
            client=addr,
            headers=headers,
            raise_server_exceptions=raise_server_exceptions,
            follow_redirects=follow_redirects,
        )
        client.portal = self.local.portal  # same event loop as the lifespan
        self._extra.append(client)
        return client

    def phone(self, addr: tuple[str, int] = PHONE_ADDR) -> CheckedClient:
        """A phone on the LAN that has scanned the join code."""
        return self.client(addr, token=self.token)

    def call(self, func: Callable[..., Any], *args: Any) -> Any:
        """Run ``func`` inside the app's event loop (an async function is awaited)."""
        return self.local.portal.call(func, *args)  # type: ignore[union-attr]

    def spy(self, role: str = "host", name: str | None = None) -> Spy:
        """Join the hub directly (no socket) and record what it broadcasts."""
        from karaoke_contracts.ws import Role

        spy = Spy()

        async def join() -> None:
            spy.conn = await self.state.hub.join(role=Role(role), send=spy.send, name=name, is_loopback=True)

        self.call(join)
        return spy

    # ------------------------------------------------------------------ helpers

    def install_track(self, fixture_id: str = DEMO_TRACK_ID, track_id: str | None = None) -> str:
        """Copy a fixture track into the library folder (before ``start`` or followed by a rescan)."""
        track_id = track_id or fixture_id
        target = self.config.library_dir / track_id
        shutil.copytree(FIXTURES_DIR / "tracks" / fixture_id, target)
        if track_id != fixture_id:
            manifest = target / "track.json"
            doc = json.loads(manifest.read_text(encoding="utf-8"))
            doc["id"] = track_id
            manifest.write_text(json.dumps(doc, indent=2), encoding="utf-8")
        return track_id

    def wait_for_job(self, job_id: str, statuses: set[str], timeout: float = 30.0) -> dict[str, Any]:
        deadline = time.time() + timeout
        job: dict[str, Any] = {}
        while time.time() < deadline:
            job = self.local.get(f"/api/jobs/{job_id}").json()
            if job["status"] in statuses:
                return job
            time.sleep(0.03)
        raise AssertionError(f"job {job_id} stayed {job.get('status')!r} (stage {job.get('stage')!r}): {job.get('error')}")


@pytest.fixture()
def make_server(tmp_path: Path) -> Iterator[Callable[..., Harness]]:
    """Factory: ``make_server(**config_overrides)`` returns a harness that is *not* started yet."""
    created: list[Harness] = []

    def factory(**overrides: Any) -> Harness:
        harness = Harness(base_config(tmp_path, **overrides))
        created.append(harness)
        return harness

    yield factory
    for harness in created:
        harness.stop()


@pytest.fixture()
def server(make_server: Callable[..., Harness]) -> Harness:
    return make_server().start()


def pytest_terminal_summary(terminalreporter: Any) -> None:
    terminalreporter.write_line(
        f"REST contract check: {validated_responses['ok']} success bodies and "
        f"{validated_responses['error']} error bodies validated against the contract models"
    )
