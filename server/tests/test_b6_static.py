"""B6: hosting the built frontends (player at /, phone page at /m/)."""
from __future__ import annotations

from pathlib import Path
from typing import Callable

import pytest
from karaoke_contracts import models as m

from karaoke_server.config import Config

from .conftest import HTTP, LOCAL_ADDR, PHONE_ADDR, Harness

PLAYER_INDEX = "<!doctype html><title>Player</title><script type=module src=/assets/app-4f3a9c.js></script>"
MOBILE_INDEX = "<!doctype html><title>Phone</title><script type=module src=/m/assets/phone-77aa01.js></script>"


def build(dist: Path, index: str, script: str) -> None:
    """A stand-in for a Vite build."""
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(index, encoding="utf-8")
    (dist / "assets" / script).write_text("console.log('hi')", encoding="utf-8")
    (dist / "assets" / "style-1b2c3d.css").write_text("body{margin:0}", encoding="utf-8")
    (dist / "pitch-worklet.js").write_text("// worklet", encoding="utf-8")
    (dist / "favicon.ico").write_bytes(b"\x00\x00\x01\x00")
    (dist / "manifest.webmanifest").write_text("{}", encoding="utf-8")
    (dist / ".vite").mkdir()
    (dist / ".vite" / "manifest.json").write_text("{}", encoding="utf-8")


@pytest.fixture()
def site(make_server: Callable[..., Harness], tmp_path: Path) -> Harness:
    """A server with both frontends "built" in folders whose paths contain spaces."""
    player, mobile = tmp_path / "web builds" / "player dist", tmp_path / "web builds" / "mobile dist"
    build(player, PLAYER_INDEX, "app-4f3a9c.js")
    build(mobile, MOBILE_INDEX, "phone-77aa01.js")
    (tmp_path / "web builds" / "secret.txt").write_text("secret", encoding="utf-8")
    return make_server(player_dist=player, mobile_dist=mobile).start()


def test_player_at_the_root(site: Harness) -> None:
    for path in ("/", "/index.html"):
        page = site.local.get(path)
        assert page.status_code == 200 and page.text == PLAYER_INDEX, path
        assert page.headers["content-type"] == "text/html; charset=utf-8"
        assert page.headers["cache-control"] == "no-cache", "the page itself is always checked for a new build"

    script = site.local.get("/assets/app-4f3a9c.js")
    assert script.status_code == 200 and script.text == "console.log('hi')"
    assert script.headers["content-type"] == "text/javascript; charset=utf-8", "module scripts need the right type"
    assert script.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert site.local.get("/assets/style-1b2c3d.css").headers["content-type"] == "text/css; charset=utf-8"
    worklet = site.local.get("/pitch-worklet.js")
    assert worklet.headers["content-type"].startswith("text/javascript") and worklet.headers["cache-control"] == "no-cache"
    assert site.local.get("/favicon.ico").headers["content-type"] == "image/x-icon"
    assert site.local.get("/manifest.webmanifest").headers["content-type"] == "application/manifest+json"
    assert site.local.head("/").status_code == 200


def test_phone_page_under_m(site: Harness) -> None:
    for path in ("/m/", f"/m/?t={site.token}", "/m/index.html"):
        page = site.local.get(path)
        assert page.status_code == 200 and page.text == MOBILE_INDEX, path
    script = site.local.get("/m/assets/phone-77aa01.js")
    assert script.status_code == 200 and script.headers["content-type"].startswith("text/javascript")
    assert site.local.get("/assets/phone-77aa01.js").status_code == 404, "the two builds do not mix"
    assert site.local.get("/m/assets/app-4f3a9c.js").status_code == 404

    no_slash = site.client(LOCAL_ADDR).get(f"/m?t={site.token}")
    assert no_slash.status_code == 307 and no_slash.headers["location"] == f"/m/?t={site.token}", "the token survives the redirect"
    assert site.client(LOCAL_ADDR).get("/m").headers["location"] == "/m/"


def test_single_page_app_fallback(site: Harness) -> None:
    for path in ("/library", "/song/trk_demo00000001/edit", "/queue/"):
        page = site.local.get(path)
        assert page.status_code == 200 and page.text == PLAYER_INDEX, path
    for path in ("/m/remote", "/m/mic/settings", "/m/queue/"):
        page = site.local.get(path)
        assert page.status_code == 200 and page.text == MOBILE_INDEX, path

    # a missing file is a 404, never the HTML page pretending to be a script
    for path in ("/assets/missing-000000.js", "/m/assets/missing.css", "/robots.txt", "/m/logo.png"):
        missing = site.local.get(path)
        assert missing.status_code == 404, path
        assert m.ApiError.model_validate(missing.json()).error.code is m.ErrorCode.NOT_FOUND

    # the API keeps its own answers
    api = site.local.get("/api/nothing-here")
    assert api.status_code == 404 and api.headers["content-type"] == "application/json"
    assert site.local.get("/api/health").json()["status"] == "ok"
    assert site.local.get("/media/trk_missing00001/x.flac").status_code == 404
    assert "Set up your phone" in site.local.get("/setup").text


def test_nothing_outside_the_build_folders_is_served(site: Harness) -> None:
    for path in (
        "/../secret.txt", "/..%2Fsecret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/..\\secret.txt",
        "/m/../../secret.txt", "/m/..%2F..%2Fsecret.txt", "/.vite/manifest.json", "/m/.vite/manifest.json",
        "/C:/Windows/win.ini", "/index.html.",
    ):
        response = site.local.get(path)
        assert "secret" not in response.text, path
        assert response.status_code == 404 or response.text in (PLAYER_INDEX, MOBILE_INDEX), path
    assert site.local.get("/.vite/manifest.json").status_code == 404, "hidden build files stay hidden"


def test_static_pages_are_open_to_the_lan_but_not_on_plain_http(site: Harness) -> None:
    visitor = site.client(PHONE_ADDR)  # another device, no token, secure listener
    assert visitor.get("/m/").text == MOBILE_INDEX
    assert visitor.get("/m/assets/phone-77aa01.js").status_code == 200
    assert visitor.get("/").text == PLAYER_INDEX, "the page loads, but its API calls and host socket are refused"
    assert visitor.get("/api/tracks").status_code == 401

    plain = site.client(PHONE_ADDR, base_url=HTTP)
    assert plain.get("/m/").status_code == 302 and plain.get("/assets/app-4f3a9c.js").status_code == 302
    host = site.client(LOCAL_ADDR, base_url=HTTP)  # http://localhost:8080/ on the karaoke computer
    assert host.get("/").text == PLAYER_INDEX and host.get("/m/").text == MOBILE_INDEX


def test_placeholder_when_a_build_is_missing(server: Harness) -> None:
    config = server.config
    assert not config.player_dist.exists() and not config.mobile_dist.exists()

    player = server.local.get("/")
    assert player.status_code == 503 and player.headers["content-type"].startswith("text/html")
    assert "The karaoke screen is not installed yet" in player.text and "npm run build" in player.text
    assert "web\\player" in player.text and "KARAOKE_PLAYER_DIST" in player.text
    assert str(config.player_dist / "index.html") in player.text
    phone = server.client(PHONE_ADDR).get(f"/m/?t={server.token}")
    assert phone.status_code == 503 and "The phone page is not installed yet" in phone.text
    assert "web\\mobile" in phone.text and "KARAOKE_MOBILE_DIST" in phone.text
    assert server.local.get("/some/page").status_code == 503
    assert server.local.get("/assets/app.js").status_code == 404, "a script request gets no HTML"
    assert server.local.get("/api/health").status_code == 200, "the rest of the server works without the pages"

    # A build that appears later is served without a restart.
    build(config.player_dist, PLAYER_INDEX, "app-4f3a9c.js")
    assert server.local.get("/").text == PLAYER_INDEX
    assert server.local.get("/m/").status_code == 503, "the other one is still missing"
    build(config.mobile_dist, MOBILE_INDEX, "phone-77aa01.js")
    assert server.local.get("/m/").text == MOBILE_INDEX


def test_build_folders_are_configurable(tmp_path: Path) -> None:
    config = Config.from_env({"KARAOKE_PLAYER_DIST": str(tmp_path / "p dist"), "KARAOKE_MOBILE_DIST": str(tmp_path / "m dist")})
    assert config.player_dist == (tmp_path / "p dist").resolve() and config.mobile_dist == (tmp_path / "m dist").resolve()
