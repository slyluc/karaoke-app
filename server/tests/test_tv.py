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
        assert token in info["url"]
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
