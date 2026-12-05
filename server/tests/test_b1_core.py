"""B1: configuration, data directory, SQLite, app factory, health and settings."""
from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Callable

import pytest
from karaoke_contracts import models as m

from karaoke_server.config import PROJECT_ROOT, Config, ConfigError, split_command
from karaoke_server.db import Database

from .conftest import FAKE_PIPELINE, Harness

# --------------------------------------------------------------------------- configuration


def test_defaults_follow_the_brief() -> None:
    config = Config.from_env({})
    assert config.data_dir == PROJECT_ROOT / "data"
    assert (config.https_port, config.http_port) == (8443, 8080)
    assert config.pipeline_cmd[1:] == ("run", "--project", str(PROJECT_ROOT / "pipeline"), "python", "-m", "karaoke_pipeline")
    assert config.job_idle_timeout_sec == 20 * 60
    assert config.library_dir == PROJECT_ROOT / "data" / "library"
    assert config.db_path.name == "karaoke.db"
    assert config.player_dist == PROJECT_ROOT / "web" / "player" / "dist"
    assert config.mobile_dist == PROJECT_ROOT / "web" / "mobile" / "dist"
    assert (PROJECT_ROOT / "contracts" / "README.md").is_file(), "project root is detected from the package location"


def test_environment_overrides(tmp_path: Path) -> None:
    config = Config.from_env(
        {
            "KARAOKE_DATA_DIR": str(tmp_path / "my data"),
            "KARAOKE_PIPELINE_CMD": '"C:\\Program Files\\Python\\python.exe" -m karaoke_contracts.fake_pipeline',
            "KARAOKE_LAN_IP": "192.168.1.20",
            "KARAOKE_HTTPS_PORT": "9443",
            "KARAOKE_JOB_IDLE_TIMEOUT_SEC": "90",
            "KARAOKE_EXTRA_HOSTS": "Karaoke.lan, party-pc",
        }
    )
    assert config.data_dir == (tmp_path / "my data").resolve()
    assert config.pipeline_cmd == ("C:\\Program Files\\Python\\python.exe", "-m", "karaoke_contracts.fake_pipeline")
    assert config.lan_ip_override == "192.168.1.20" and config.https_port == 9443
    assert config.job_idle_timeout_sec == 90.0
    assert config.extra_hosts == ("karaoke.lan", "party-pc")


def test_pipeline_command_forms() -> None:
    assert split_command('["uv", "run", "--project", "C:/Karaoke app/pipeline", "python"]') == (
        "uv", "run", "--project", "C:/Karaoke app/pipeline", "python",
    )
    assert split_command("python -m karaoke_contracts.fake_pipeline") == ("python", "-m", "karaoke_contracts.fake_pipeline")
    assert split_command(r"C:\tools\py.exe -m x") == (r"C:\tools\py.exe", "-m", "x")
    with pytest.raises(ConfigError):
        split_command("   ")
    with pytest.raises(ConfigError):
        split_command('["python", 3]')


def test_bad_environment_values_are_explained() -> None:
    with pytest.raises(ConfigError, match="KARAOKE_HTTPS_PORT must be a number"):
        Config.from_env({"KARAOKE_HTTPS_PORT": "https"})
    with pytest.raises(ConfigError, match="must be different"):
        Config.from_env({"KARAOKE_HTTPS_PORT": "8080"})


# --------------------------------------------------------------------------- database


def test_database_round_trip(tmp_path: Path) -> None:
    from karaoke_contracts.ws import QueueItem

    path = tmp_path / "with space" / "karaoke.db"
    db = Database(path)
    assert db.load_settings() == m.Settings()
    db.save_settings(m.Settings(hold_processing_during_playback=True, max_duration_sec=420))
    items = [
        QueueItem(queue_id="q_aaaaaaa1", track_id="trk_demo00000001", title="One", artist=None, requested_by="Sam", requested_by_id="cli_abcd1234"),
        QueueItem(queue_id="q_aaaaaaa2", track_id="trk_demo00000002", title="Two", artist="X", requested_by="Kim", requested_by_id="cli_abcd5678"),
    ]
    db.save_queue(items)
    db.close()

    again = Database(path)
    assert again.load_settings().hold_processing_during_playback is True
    assert again.load_settings().max_duration_sec == 420
    assert again.load_queue() == items
    again.save_queue(items[1:])
    assert [item.queue_id for item in again.load_queue()] == ["q_aaaaaaa2"]
    again.close()


# --------------------------------------------------------------------------- app, health, settings


def test_start_creates_the_data_directory(server: Harness) -> None:
    config = server.config
    assert " " in str(config.data_dir)
    for folder in (config.library_dir, config.uploads_dir, config.certs_dir, config.models_dir):
        assert folder.is_dir(), folder
    assert config.db_path.is_file()


def test_health(server: Harness) -> None:
    response = server.local.get("/api/health")
    assert response.status_code == 200
    health = m.Health.model_validate(response.json())
    assert health.status == "ok" and health.contracts_version == m.CONTRACTS_VERSION
    assert health.server_version == "0.1.0" and health.disk_free_gb > 0
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"


def test_health_reports_the_pipeline_doctor(make_server: Callable[..., Harness]) -> None:
    server = make_server(run_doctor=True).start()
    server.call(server.state.doctor.wait)
    health = m.Health.model_validate(server.local.get("/api/health").json())
    assert health.status == "ok" and health.pipeline.ok and health.pipeline.detail is None
    assert health.gpu is not None and health.gpu.name == "Fake GPU" and health.gpu.vram_total_mb == 6144


def test_health_is_degraded_when_the_pipeline_cannot_start(make_server: Callable[..., Harness]) -> None:
    server = make_server(run_doctor=True, pipeline_cmd=(sys.executable, "-c", "import sys; sys.exit(7)")).start()
    server.call(server.state.doctor.wait)
    health = m.Health.model_validate(server.local.get("/api/health").json())
    assert health.status == "degraded" and health.pipeline.ok is False and health.gpu is None
    assert "song-processing tools" in (health.pipeline.detail or "")

    missing = make_server(run_doctor=True, pipeline_cmd=("no-such-program-for-karaoke",)).start()
    missing.call(missing.state.doctor.wait)
    assert missing.local.get("/api/health").json()["pipeline"]["ok"] is False


def test_health_is_degraded_when_the_disk_is_nearly_full(make_server: Callable[..., Harness]) -> None:
    server = make_server(min_free_disk_gb=10_000_000.0).start()
    assert server.local.get("/api/health").json()["status"] == "degraded"


def test_settings_defaults_update_and_persist(server: Harness) -> None:
    assert m.Settings.model_validate(server.local.get("/api/settings").json()) == m.Settings()

    new = {"holdProcessingDuringPlayback": True, "useLrclibByDefault": True, "maxDurationSec": 480}
    saved = server.local.put("/api/settings", json=new)
    assert saved.status_code == 200 and saved.json() == new
    assert server.local.get("/api/settings").json() == new

    server.restart()
    assert server.local.get("/api/settings").json() == new, "settings live in SQLite"


def test_settings_validation_errors_use_the_contract_shape(server: Harness) -> None:
    too_short = server.local.put("/api/settings", json={"maxDurationSec": 5})
    assert too_short.status_code == 422
    error = m.ApiError.model_validate(too_short.json()).error
    assert error.code is m.ErrorCode.VALIDATION_ERROR and "maxDurationSec" in error.message
    assert error.details["errors"][0]["field"] == "maxDurationSec"

    unknown_field = server.local.put("/api/settings", json={"somethingElse": 1})
    assert unknown_field.status_code == 422, "unknown fields are rejected"

    not_json = server.local.put("/api/settings", content=b"{nope", headers={"Content-Type": "application/json"})
    assert not_json.status_code == 400 and not_json.json()["error"]["code"] == "BAD_REQUEST"
    assert server.local.get("/api/settings").json() == m.Settings().to_json_dict()


def test_settings_access_rule(server: Harness) -> None:
    stranger = server.client()
    assert stranger.get("/api/settings").status_code == 401
    assert stranger.get("/api/settings").json()["error"]["code"] == "UNAUTHORIZED"
    assert stranger.get("/api/health").status_code == 401

    phone = server.phone()
    assert phone.get("/api/settings").status_code == 200
    assert phone.get("/api/health").status_code == 200
    assert server.client().get(f"/api/settings?t={server.token}").status_code == 200, "token as ?t="
    assert server.client(token="wrong-token").get("/api/settings").status_code == 401

    refused = phone.put("/api/settings", json=m.Settings(max_duration_sec=60).to_json_dict())
    assert refused.status_code == 403 and refused.json()["error"]["code"] == "FORBIDDEN"
    assert server.local.get("/api/settings").json()["maxDurationSec"] == 600, "a phone cannot change settings"


def test_unknown_routes_and_methods_answer_with_api_errors(server: Harness) -> None:
    missing = server.local.get("/api/no-such-thing")
    assert missing.status_code == 404 and m.ApiError.model_validate(missing.json()).error.code is m.ErrorCode.NOT_FOUND
    wrong_method = server.local.delete("/api/health")
    assert wrong_method.status_code == 405
    m.ApiError.model_validate(wrong_method.json())


def test_unexpected_errors_answer_500_internal(server: Harness, monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(self: Any) -> Any:
        raise RuntimeError("kaboom")

    monkeypatch.setattr(type(server.state), "health", boom)
    quiet = server.client(("127.0.0.1", 51001), raise_server_exceptions=False)
    response = quiet.get("/api/health")
    assert response.status_code == 500
    error = m.ApiError.model_validate(response.json()).error
    assert error.code is m.ErrorCode.INTERNAL and "kaboom" not in error.message


def test_the_fake_pipeline_is_the_configured_command(server: Harness) -> None:
    assert server.config.pipeline_cmd == FAKE_PIPELINE
