"""B4: the real ``/ws`` endpoint around the contract hub: one host, three phones."""
from __future__ import annotations

import asyncio
import itertools
import json
import shutil
import time
from contextlib import ExitStack
from typing import Any, Callable
from urllib.parse import urlencode

import pytest
from karaoke_contracts import models as m
from karaoke_contracts.paths import DEMO_INSTRUMENTAL_TRACK_ID, DEMO_TRACK_ID, FIXTURES_DIR
from karaoke_contracts.ws import WS_EVENTS, Envelope, Hello, RoomState
from starlette.testclient import WebSocketDenialResponse
from starlette.websockets import WebSocketDisconnect

from karaoke_server.realtime import ClientSocket

from .conftest import LOCAL_ADDR, PHONE2_ADDR, PHONE3_ADDR, PHONE_ADDR, Harness

LAN_IP = "192.168.1.20"
MDNS = "0a1b2c3d-1111-2222-3333-444455556666.local"
_ping = itertools.count(1)


def sample(type_: str) -> dict[str, Any]:
    return json.loads((FIXTURES_DIR / "ws" / f"{type_}.json").read_text(encoding="utf-8"))["payload"]


class Sock:
    """A test WebSocket that remembers everything it received and checks it against the contract."""

    def __init__(self, session: Any) -> None:
        self.session = session
        self.seen: list[dict[str, Any]] = []

    def _receive(self) -> dict[str, Any]:
        envelope = self.session.receive_json()
        parsed = Envelope.model_validate(envelope)
        assert parsed.v == 1 and parsed.ts > 1_700_000_000_000
        spec = WS_EVENTS[envelope["type"]]
        payload = spec.payload.model_validate(envelope["payload"])
        assert payload.to_json_dict() == envelope["payload"], f"{envelope['type']}: payload is not in canonical wire form"
        self.seen.append(envelope)
        return envelope

    def read_until(self, type_: str, limit: int = 300) -> dict[str, Any]:
        for _ in range(limit):
            envelope = self._receive()
            if envelope["type"] == type_:
                return envelope
        raise AssertionError(f"no {type_} within {limit} messages")

    def send(self, type_: str, payload: dict[str, Any] | None = None, to: str | None = None, **extra: Any) -> None:
        self.session.send_json({"v": 1, "type": type_, "to": to, "payload": payload or {}, **extra})

    def sync(self) -> list[dict[str, Any]]:
        """Everything delivered to this socket up to now (waits for a ping to come back)."""
        t0 = float(next(_ping))
        self.send("time.ping", {"t0": t0})
        got: list[dict[str, Any]] = []
        while True:
            envelope = self._receive()
            if envelope["type"] == "time.pong" and envelope["payload"]["t0"] == t0:
                return got
            got.append(envelope)

    def of(self, type_: str) -> list[dict[str, Any]]:
        return [env for env in self.seen if env["type"] == type_]

    def expect_close(self) -> int:
        with pytest.raises(WebSocketDisconnect) as closed:
            for _ in range(50):
                self._receive()
        return closed.value.code


def wait_until(condition: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if condition():
            return
        time.sleep(0.02)
    raise AssertionError("condition was not met in time")


def ws_url(role: str | None, *, plain: bool = False, **params: Any) -> str:
    """An absolute URL: ``wss://`` is the TLS listener, ``ws://`` (plain=True) the plain one.
    (The test client ignores its base URL for WebSockets, so the listener is chosen here.)"""
    query = {"role": role, **{k: v for k, v in params.items() if v is not None}}
    base = "ws://localhost:8080" if plain else "wss://localhost:8443"
    return f"{base}/ws?" + urlencode({k: v for k, v in query.items() if v is not None})


def open_socket(stack: ExitStack, client: Any, role: str | None, headers: dict[str, str] | None = None, **params: Any) -> Sock:
    return Sock(stack.enter_context(client.websocket_connect(ws_url(role, **params), headers=headers or {})))


@pytest.fixture()
def room(make_server: Callable[..., Harness]) -> Harness:
    server = make_server(lan_ip_override=LAN_IP)
    server.install_track(DEMO_TRACK_ID)
    server.install_track(DEMO_INSTRUMENTAL_TRACK_ID)
    return server.start()


# --------------------------------------------------------------------------- the room


def test_one_host_and_three_phones(room: Harness) -> None:
    with ExitStack() as stack:
        host = open_socket(stack, room.local, "host")
        hello = host.read_until("hello")
        host_id = Hello.model_validate(hello["payload"]).client_id
        assert hello["from"] == "server" and hello["to"] == host_id and hello["payload"]["role"] == "host"
        assert hello["payload"]["iceServers"] == [] and hello["payload"]["contractsVersion"] == m.CONTRACTS_VERSION

        phones: list[Sock] = []
        ids: list[str] = []
        for addr, name in ((PHONE_ADDR, "Sam"), (PHONE2_ADDR, "Kim"), (PHONE3_ADDR, "  Alex   the   Great  ")):
            phone = open_socket(stack, room.client(addr), "phone", t=room.token, name=name)
            joined = Hello.model_validate(phone.read_until("hello")["payload"])
            assert joined.role == "phone" and joined.room.host_connected and joined.room.host_epoch == 1
            assert phone.read_until("queue.state")["payload"] == {"items": []}
            phones.append(phone)
            ids.append(joined.client_id)
        sam, kim, alex = phones
        assert len({host_id, *ids}) == 4

        host.sync()
        state = RoomState.model_validate(host.of("room.state")[-1]["payload"])
        assert [p.name for p in state.phones] == ["Sam", "Kim", "Alex the Great"]
        assert len({p.color for p in state.phones}) == 3 and state.max_mics == 4
        for phone in phones:
            phone.sync()

        # phone -> host; a client cannot choose who it appears to be
        sam.send("playback.command", {"action": "pause"}, **{"from": ids[1], "ts": 1})
        sam.sync()
        command = [e for e in host.sync() if e["type"] == "playback.command"]
        assert len(command) == 1 and command[0]["from"] == ids[0] and command[0]["to"] == host_id
        assert command[0]["payload"] == {"action": "pause", "positionSec": None} and command[0]["ts"] > 1
        assert kim.sync() == [] and alex.sync() == [], "a command for the host reaches nobody else"

        # host -> everyone else, cached
        host.send("playback.state", sample("playback.state"))
        host.send("mixer.state", sample("mixer.state"))
        assert [e["type"] for e in host.sync()] == []
        for phone in phones:
            got = phone.sync()
            assert [e["type"] for e in got] == ["playback.state", "mixer.state"]
            assert got[0]["from"] == host_id and got[0]["payload"]["status"] == "playing"

        # host -> one phone
        host.send("mic.level", sample("mic.level"), to=ids[1])
        host.sync()
        assert [e["type"] for e in kim.sync()] == ["mic.level"]
        assert sam.sync() == [] and alex.sync() == []

        # WebRTC signaling, with the host's mDNS name replaced by the LAN address
        sam.send("rtc.offer", {"connId": 1, "sdp": "offer-sdp", "iceRestart": False})
        sam.sync()
        offer = [e for e in host.sync() if e["type"] == "rtc.offer"]
        assert offer and offer[0]["from"] == ids[0] and offer[0]["payload"]["sdp"] == "offer-sdp"
        host.send("rtc.answer", {"connId": 1, "sdp": f"c=IN IP4 {MDNS}\r\na=ptime:10"}, to=ids[0])
        candidate = {"candidate": f"candidate:1 1 udp 2113937151 {MDNS} 51234 typ host", "sdpMid": "0", "sdpMLineIndex": 0, "usernameFragment": None}
        host.send("rtc.ice", {"connId": 1, "candidate": candidate}, to=ids[0])
        host.sync()
        signaling = {e["type"]: e for e in sam.sync()}
        assert signaling["rtc.answer"]["payload"]["sdp"] == f"c=IN IP4 {LAN_IP}\r\na=ptime:10"
        assert f"{LAN_IP} 51234" in signaling["rtc.ice"]["payload"]["candidate"]["candidate"]

        sam.send("mic.state", {"status": "live", "muted": False, "constraints": None})
        sam.sync()
        mic = {p["name"]: p["mic"] for p in [e for e in host.sync() if e["type"] == "room.state"][-1]["payload"]["phones"]}
        assert mic == {"Sam": "live", "Kim": "off", "Alex the Great": "off"}

        # things a phone may not do, and messages nobody can read
        kim.send("playback.state", sample("playback.state"))
        kim.send("no.such.type")
        kim.send("mixer.command", {"path": "stems.drums", "value": 1})
        kim.session.send_text("{not json")
        kim.session.send_bytes(b"\x00\x01")
        errors = [(e["payload"]["code"], e["payload"]["replyTo"]) for e in kim.sync() if e["type"] == "error"]
        assert errors == [
            ("FORBIDDEN", "playback.state"),
            ("UNKNOWN_TYPE", "no.such.type"),
            ("VALIDATION_ERROR", "mixer.command"),
            ("BAD_REQUEST", None),
            ("BAD_REQUEST", None),
        ]
        assert [e["type"] for e in host.sync()] == [], "none of that reached the host"

        # a phone leaving is announced to the host
        alex.session.close()
        left = host.read_until("rtc.hangup")
        assert left["from"] == ids[2] and left["payload"] == {"connId": None, "reason": "peer_left"}
        assert len(host.read_until("room.state")["payload"]["phones"]) == 2

        # a phone that joins late gets the cached state replayed
        late = open_socket(stack, room.client(PHONE3_ADDR), "phone", t=room.token, name="Late")
        late.read_until("hello")
        replay = [e["type"] for e in late.sync()]
        assert replay[:3] == ["playback.state", "mixer.state", "queue.state"]


def test_microphone_slots_are_limited(make_server: Callable[..., Harness]) -> None:
    server = make_server(max_mics=1).start()
    with ExitStack() as stack:
        host = open_socket(stack, server.local, "host")
        first = open_socket(stack, server.client(PHONE_ADDR), "phone", t=server.token)
        second = open_socket(stack, server.client(PHONE2_ADDR), "phone", t=server.token)
        assert first.read_until("hello")["payload"]["room"]["maxMics"] == 1
        first.send("rtc.offer", {"connId": 1, "sdp": "s", "iceRestart": False})
        first.sync()
        second.send("rtc.offer", {"connId": 1, "sdp": "s", "iceRestart": False})
        errors = [e["payload"] for e in second.sync() if e["type"] == "error"]
        assert errors and errors[0]["code"] == "ROOM_FULL" and errors[0]["replyTo"] == "rtc.offer"
        assert len([e for e in host.sync() if e["type"] == "rtc.offer"]) == 1


# --------------------------------------------------------------------------- access rule


def test_token_is_required_for_other_devices(room: Harness) -> None:
    stranger = room.client(PHONE_ADDR)
    for params in ({}, {"t": "wrong"}, {"t": ""}):
        with stranger.websocket_connect(ws_url("phone", **params)) as session:
            sock = Sock(session)
            error = sock._receive()
            assert error["type"] == "error" and error["payload"]["code"] == "UNAUTHORIZED", "the hub client stops reconnecting on this"
            assert sock.expect_close() == 4401

    with ExitStack() as stack:
        by_query = open_socket(stack, room.client(PHONE_ADDR), "phone", t=room.token)
        assert by_query.read_until("hello")["payload"]["role"] == "phone"
        by_header = open_socket(stack, room.client(PHONE2_ADDR, token=room.token), "phone")
        assert by_header.read_until("hello")["payload"]["role"] == "phone"
        local = open_socket(stack, room.client(LOCAL_ADDR), "phone")
        assert local.read_until("hello")["payload"]["role"] == "phone", "the karaoke computer itself needs no token"
        assert room.state.realtime.connection_count == 3
    wait_until(lambda: room.state.realtime.connection_count == 0)


def test_host_role_is_local_only(room: Harness) -> None:
    with room.client(PHONE_ADDR).websocket_connect(ws_url("host", t=room.token)) as session:
        sock = Sock(session)
        error = sock._receive()
        assert error["type"] == "error" and error["payload"]["code"] == "FORBIDDEN"
        assert sock.expect_close() == 4403
    assert room.state.hub.host is None

    with ExitStack() as stack:
        host = open_socket(stack, room.local, "host")
        assert host.read_until("hello")["payload"]["role"] == "host"
        own = sorted(a for a in room.state.local_addresses.snapshot() if "." in a and not a.startswith("127."))
        if own:  # this machine has a network address: a request from it is local too
            from_own_address = open_socket(stack, room.client((own[0], 51234)), "host")
            assert from_own_address.read_until("hello")["payload"]["role"] == "host"


def test_bad_parameters_close_with_4400(room: Harness) -> None:
    for role in (None, "dj", ""):
        with room.local.websocket_connect(ws_url(role)) as session:
            sock = Sock(session)
            assert sock._receive()["payload"]["code"] == "BAD_REQUEST"
            assert sock.expect_close() == 4400

    # a malformed clientId is replaced, not refused
    with room.local.websocket_connect(ws_url("phone", clientId="not-an-id")) as session:
        assert Sock(session).read_until("hello")["payload"]["clientId"].startswith("cli_")


def test_plain_listener_serves_the_live_connection_to_the_host_only(room: Harness) -> None:
    # Another device on plain HTTP: refused before the handshake, even with the token.
    with pytest.raises((WebSocketDisconnect, WebSocketDenialResponse)):
        with room.client(PHONE_ADDR).websocket_connect(ws_url("phone", plain=True, t=room.token)):
            pass
    # The host page at http://localhost:8080 works.
    with room.client(LOCAL_ADDR).websocket_connect(ws_url("host", plain=True)) as session:
        assert Sock(session).read_until("hello")["payload"]["role"] == "host"


def test_other_websites_cannot_open_the_live_connection(room: Harness) -> None:
    for headers in ({"Origin": "https://evil.example"}, {"Origin": "null"}, {"Host": "evil.example"}):
        with pytest.raises((WebSocketDisconnect, WebSocketDenialResponse)):
            with room.local.websocket_connect(ws_url("host"), headers=headers):
                pass
    assert room.state.hub.host is None
    for origin in ("http://localhost:8080", "https://localhost:8443", "http://127.0.0.1:5173", f"https://{room.state.hostname}:8443"):
        with room.local.websocket_connect(ws_url("host"), headers={"Origin": origin}) as session:
            assert Sock(session).read_until("hello")["payload"]["role"] == "host", origin

    # the same protection for REST calls that change something
    refused = room.local.put("/api/settings", json=m.Settings().to_json_dict(), headers={"Origin": "https://evil.example"})
    assert refused.status_code == 403 and refused.json()["error"]["code"] == "FORBIDDEN"
    rebinding = room.local.get("/api/session", headers={"Host": "attacker.example:8080"})
    assert rebinding.status_code == 403


# --------------------------------------------------------------------------- queue


def test_queue_survives_a_restart(room: Harness) -> None:
    with ExitStack() as stack:
        host = open_socket(stack, room.local, "host")
        phone = open_socket(stack, room.phone(), "phone", t=room.token, name="Sam")
        phone.read_until("hello")
        phone.send("queue.command", {"action": "add", "trackId": DEMO_TRACK_ID})
        phone.send("queue.command", {"action": "add", "trackId": DEMO_INSTRUMENTAL_TRACK_ID})
        phone.send("queue.command", {"action": "add", "trackId": DEMO_TRACK_ID})
        phone.sync()
        items = phone.of("queue.state")[-1]["payload"]["items"]
        assert [i["trackId"] for i in items] == [DEMO_TRACK_ID, DEMO_INSTRUMENTAL_TRACK_ID, DEMO_TRACK_ID]
        assert items[0]["requestedBy"] == "Sam" and items[0]["title"] == "Demo song (synthetic)"
        phone.send("queue.command", {"action": "move", "queueId": items[2]["queueId"], "toIndex": 0})
        phone.sync()
        moved = phone.of("queue.state")[-1]["payload"]["items"]
        host.sync()
        assert host.of("queue.state")[-1]["payload"]["items"] == moved, "everyone sees the same queue"

        phone.send("queue.command", {"action": "add", "trackId": "trk_missing00001"})
        assert [e["payload"]["code"] for e in phone.sync() if e["type"] == "error"] == ["NOT_FOUND"]

    old_token = room.token
    room.restart()
    assert room.token != old_token, "the room token is new at every start"
    with ExitStack() as stack:
        phone = open_socket(stack, room.phone(), "phone", t=room.token)
        assert phone.read_until("queue.state")["payload"]["items"] == moved, "same items, ids and order"

    # a song that disappeared while the server was down is dropped from the stored queue
    room.stop()
    shutil.rmtree(room.config.library_dir / DEMO_INSTRUMENTAL_TRACK_ID)
    room.start()
    with ExitStack() as stack:
        host = open_socket(stack, room.local, "host")
        remaining = host.read_until("queue.state")["payload"]["items"]
        assert [i["trackId"] for i in remaining] == [DEMO_TRACK_ID, DEMO_TRACK_ID]
        host.send("queue.command", {"action": "clear"})
        host.sync()
    room.restart()
    with ExitStack() as stack:
        assert open_socket(stack, room.local, "host").read_until("queue.state")["payload"]["items"] == []


# --------------------------------------------------------------------------- server broadcasts


def test_job_and_library_changes_reach_every_socket(room: Harness) -> None:
    with ExitStack() as stack:
        host = open_socket(stack, room.local, "host")
        phone = open_socket(stack, room.phone(), "phone", t=room.token)
        host.read_until("hello")
        phone.read_until("hello")

        created = phone_client_post_job(room)
        for sock in (host, phone):
            completed = sock.read_until("job.completed")
            assert completed["from"] == "server" and completed["to"] is None
            assert completed["payload"]["jobId"] == created["id"]
            kinds = [e["type"] for e in sock.seen if e["type"].startswith("job.") or e["type"] == "tracks.changed"]
            assert kinds[0] == "job.updated" and kinds[-2:] == ["tracks.changed", "job.completed"]
            assert "job.progress" in kinds
            statuses = [e["payload"]["job"]["status"] for e in sock.of("job.updated")]
            assert statuses == ["queued", "running"]
        track_id = host.of("job.completed")[-1]["payload"]["trackId"]

        failing = room.local.post("/api/jobs", json={"source": {"kind": "youtube", "url": "https://www.youtube.com/watch?v=fail-oom001"}})
        failed = phone.read_until("job.failed")
        assert failed["payload"]["jobId"] == failing.json()["job"]["id"] and failed["payload"]["error"]["code"] == "GPU_OOM"

        # the new track can be queued by a phone, and deleting it clears it from the queue again
        phone.send("queue.command", {"action": "add", "trackId": track_id})
        phone.sync()
        assert phone.of("queue.state")[-1]["payload"]["items"][0]["trackId"] == track_id
        assert room.local.delete(f"/api/tracks/{track_id}").status_code == 200
        assert host.read_until("tracks.changed")["payload"] == {"reason": "deleted", "trackId": track_id}
        phone.sync()
        assert phone.of("queue.state")[-1]["payload"]["items"] == []


def phone_client_post_job(room: Harness) -> dict[str, Any]:
    response = room.phone().post("/api/jobs", json={"source": {"kind": "youtube", "url": "https://www.youtube.com/watch?v=demo0000009"}})
    assert response.status_code == 202
    return response.json()["job"]


# --------------------------------------------------------------------------- replacement and shutdown


def test_a_new_host_replaces_the_old_one(room: Harness) -> None:
    with ExitStack() as stack:
        old_host = open_socket(stack, room.local, "host")
        phone = open_socket(stack, room.phone(), "phone", t=room.token, name="Sam")
        phone_id = phone.read_until("hello")["payload"]["clientId"]
        old_host.read_until("hello")

        new_host = open_socket(stack, room.client(LOCAL_ADDR), "host")
        assert new_host.read_until("hello")["payload"]["room"]["hostEpoch"] == 2
        replaced = old_host.read_until("error")
        assert replaced["payload"]["code"] == "HOST_REPLACED"
        assert old_host.expect_close() == 1000
        old_host.session.close()  # what a browser does when the server closes the socket
        hangup = phone.read_until("rtc.hangup")
        assert hangup["from"] == "server" and hangup["payload"]["reason"] == "host_left"
        assert phone.read_until("room.state")["payload"]["hostEpoch"] == 2
        wait_until(lambda: room.state.realtime.connection_count == 2)  # the replaced socket is gone

        # the same phone connecting again (page reload) takes over its old id
        again = open_socket(stack, room.phone(PHONE2_ADDR), "phone", t=room.token, name="Sam", clientId=phone_id)
        assert again.read_until("hello")["payload"]["clientId"] == phone_id
        assert phone.read_until("error")["payload"]["code"] == "CLIENT_REPLACED"
        assert phone.expect_close() == 1000
        assert new_host.read_until("rtc.hangup")["payload"]["reason"] == "peer_reconnected"
        again.send("playback.command", {"action": "play"})
        assert new_host.read_until("playback.command")["from"] == phone_id


def test_shutdown_closes_every_socket_and_kills_the_pipeline(room: Harness) -> None:
    from karaoke_server.app import stop_state

    with ExitStack() as stack:
        host = open_socket(stack, room.local, "host")
        phone = open_socket(stack, room.phone(), "phone", t=room.token)
        host.read_until("hello")
        phone.read_until("hello")
        job = room.local.post("/api/jobs", json={"source": {"kind": "youtube", "url": "https://www.youtube.com/watch?v=hang0000001"}}).json()["job"]
        room.wait_for_job(job["id"], {"running"})
        process = room.state.jobs._current.process  # type: ignore[union-attr]
        assert process is not None and process.returncode is None

        room.call(stop_state, room.state)  # what the lifespan does when the server stops

        assert host.expect_close() == 1001, "sockets are told the server is going away"
        assert phone.expect_close() == 1001
        assert process.returncode is not None, "the pipeline was killed"
    room.stop()  # the real shutdown afterwards finds nothing left to do
    room.start()
    assert room.local.get(f"/api/jobs/{job['id']}").json()["error"]["retryable"] is True


# --------------------------------------------------------------------------- the outbox


def test_a_client_that_does_not_read_is_dropped() -> None:
    class StuckSocket:
        def __init__(self) -> None:
            self.sent: list[str] = []
            self.closed_with: tuple[int, str] | None = None

        async def send_text(self, text: str) -> None:
            self.sent.append(text)

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed_with = (code, reason)

    async def scenario() -> None:
        stuck = StuckSocket()
        socket = ClientSocket(stuck, max_pending=3)  # type: ignore[arg-type]
        for n in range(3):
            await socket.send({"n": n})  # queued: nobody is writing yet
        with pytest.raises(ConnectionError):
            await socket.send({"n": 3})
        with pytest.raises(ConnectionError):
            await socket.send({"n": 4})
        await asyncio.wait_for(socket.writer(), timeout=2)
        assert stuck.sent == [] and stuck.closed_with is not None and stuck.closed_with[0] == 1013

        # the normal case: messages go out in order, then the close
        fine = StuckSocket()
        socket = ClientSocket(fine, max_pending=3)  # type: ignore[arg-type]
        await socket.send({"n": 1})
        await socket.send({"text": "blåbær"})
        await socket.close(1001, "bye")
        await socket.close(1000, "ignored")
        await asyncio.wait_for(socket.writer(), timeout=2)
        assert fine.sent == ['{"n":1}', '{"text":"blåbær"}'] and fine.closed_with == (1001, "bye")

    asyncio.run(scenario())
