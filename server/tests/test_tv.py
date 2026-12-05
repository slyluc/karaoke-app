"""TV capability is PC-controlled, separate from phone access and revocable."""
from starlette.testclient import TestClient
from karaoke_server.app import create_app
from .conftest import base_config, HTTP, LOCAL_ADDR, PHONE_ADDR


def test_tv_access_and_revocation(tmp_path):
    app = create_app(base_config(tmp_path))
    with TestClient(app, base_url=HTTP, client=LOCAL_ADDR) as pc:
        tv = TestClient(app, base_url=HTTP, client=PHONE_ADDR)
        state = app.state.karaoke
        assert pc.get("/api/tv").json()["enabled"] is False
        assert tv.get("/api/tracks").status_code == 403
        assert tv.get(f"/api/tracks?t={state.token}").status_code == 403
        info = pc.put("/api/tv", json={"enabled": True}).json()
        token = state.access.tv_token
        assert token and token != state.token
        assert "?" not in info["url"]
        assert len(info["code"]) == 6 and info["code"].isascii() and info["code"].isdigit()
        assert tv.get(f"/api/tracks?t={token}").status_code == 200
        assert tv.get("/api/tracks").status_code == 200  # cookie covers media/assets too
        assert tv.get("/api/session").status_code == 200
        assert tv.put("/api/tv", json={"enabled": False}).status_code == 403
        with pc.websocket_connect("ws://localhost:8080/ws?role=host") as local_ws:
            assert local_ws.receive_json()["type"] == "hello"
            with tv.websocket_connect(f"ws://localhost:8080/ws?role=host&t={token}") as tv_ws:
                assert tv_ws.receive_json()["type"] == "hello"
                assert state.hub.host.is_loopback is False
                pc.put("/api/tv", json={"enabled": False}).raise_for_status()
                assert state.hub.host is None
                for _ in range(10):
                    message = tv_ws.receive_json()
                    if message["type"] == "error":
                        assert message["payload"]["code"] == "FORBIDDEN"
                        break
                else:
                    raise AssertionError("TV did not receive revocation")
        assert tv.get(f"/api/tracks?t={token}").status_code == 403
        pc.put("/api/tv", json={"enabled": True}).raise_for_status()
        assert state.access.tv_token != token
        assert tv.get(f"/api/tracks?t={token}").status_code == 403


def test_tv_pairing_without_token_in_url(tmp_path):
    app = create_app(base_config(tmp_path))
    with TestClient(app, base_url=HTTP, client=LOCAL_ADDR) as pc:
        tv = TestClient(app, base_url=HTTP, client=PHONE_ADDR)
        assert "Enable" in tv.get("/").text
        info = pc.put("/api/tv", json={"enabled": True}).json()
        page = tv.get("/")
        assert "Six-digit code" in page.text
        assert page.headers["referrer-policy"] == "same-origin"
        wrong = tv.post("/tv", data={"code": "wrong"})
        assert wrong.status_code == 400
        assert wrong.headers["referrer-policy"] == "same-origin"
        response = tv.post("/tv", data={"code": info["code"]}, headers={"Origin": HTTP}, follow_redirects=False)
        assert response.status_code == 303 and response.headers["location"] == "/"
        assert "HttpOnly" in response.headers["set-cookie"]
        assert tv.get("/api/tracks").status_code == 200
        with tv.websocket_connect("ws://localhost:8080/ws?role=host") as ws:
            assert ws.receive_json()["type"] == "hello"
        pc.put("/api/tv", json={"enabled": False}).raise_for_status()
        assert tv.get("/api/tracks").status_code == 403
        assert "Enable" in tv.post("/tv", data={"code": info["code"]}).text


def test_tv_pairing_attempt_limit_and_origin(tmp_path):
    app = create_app(base_config(tmp_path))
    with TestClient(app, base_url=HTTP, client=LOCAL_ADDR) as pc:
        tv = TestClient(app, base_url=HTTP, client=PHONE_ADDR)
        info = pc.put("/api/tv", json={"enabled": True}).json()
        assert tv.post("/tv", data={"code": info["code"]}, headers={"Origin": "https://elsewhere.example"}).status_code == 403
        for _ in range(5):
            assert tv.post("/tv", data={"code": "wrong"}).status_code == 400
        assert tv.post("/tv", data={"code": info["code"]}).status_code == 429
        app.state.karaoke.access.tv_attempts[:] = [at - 61 for at in app.state.karaoke.access.tv_attempts]
        assert tv.post("/tv", data={"code": info["code"]}, follow_redirects=False).status_code == 303
