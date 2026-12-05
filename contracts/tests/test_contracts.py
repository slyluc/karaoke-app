"""Contract tests: fixtures, schemas, validator, reference hub, fake pipeline and mock hub."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from jsonschema import Draft202012Validator

from karaoke_contracts import models as m
from karaoke_contracts import ws
from karaoke_contracts.export import combined_schema, outputs
from karaoke_contracts.hub import Hub
from karaoke_contracts.paths import DEMO_INSTRUMENTAL_TRACK_ID, DEMO_TRACK_ID, FIXTURES_DIR, SCHEMAS_DIR
from karaoke_contracts.validate import load_track, validate_track

# --------------------------------------------------------------------------- schemas and fixtures


def test_generated_files_are_up_to_date() -> None:
    stale = [str(path) for path, content in outputs().items() if not path.is_file() or path.read_text(encoding="utf-8") != content]
    assert not stale, f"run `python -m karaoke_contracts.export`: {stale}"


def _validator_for(model_name: str) -> Draft202012Validator:
    schema = combined_schema()
    return Draft202012Validator({"$ref": f"#/$defs/{model_name}", "$defs": schema["$defs"]})


def test_every_ws_type_has_a_valid_fixture() -> None:
    for type_, spec in ws.WS_EVENTS.items():
        path = FIXTURES_DIR / "ws" / f"{type_}.json"
        assert path.is_file(), f"missing fixture for {type_}"
        raw = json.loads(path.read_text(encoding="utf-8"))
        envelope = ws.Envelope.model_validate(raw)
        assert envelope.type == type_
        payload = spec.payload.model_validate(envelope.payload)
        assert payload.to_json_dict() == envelope.payload, f"{type_}: fixture is not in canonical wire form"
        errors = list(_validator_for(spec.payload.__name__).iter_errors(envelope.payload))
        assert not errors, f"{type_}: {errors[0].message}"


def test_ws_fixture_senders_match_routing_table() -> None:
    for type_, spec in ws.WS_EVENTS.items():
        raw = json.loads((FIXTURES_DIR / "ws" / f"{type_}.json").read_text(encoding="utf-8"))
        sender = "server" if raw["from"] == "server" else ("host" if "host" in raw["from"] else "phone")
        assert sender in spec.senders, f"{type_}: fixture sent by {sender}, table allows {sorted(spec.senders)}"


@pytest.mark.parametrize("track_id", [DEMO_TRACK_ID, DEMO_INSTRUMENTAL_TRACK_ID])
def test_fixture_tracks_are_valid(track_id: str) -> None:
    track_dir = FIXTURES_DIR / "tracks" / track_id
    doc = json.loads((track_dir / "track.json").read_text(encoding="utf-8"))
    assert validate_track(doc, track_dir=track_dir, check_audio=True) == []
    standalone = json.loads((SCHEMAS_DIR / "track.schema.json").read_text(encoding="utf-8"))
    assert list(Draft202012Validator(standalone).iter_errors(doc)) == []


REST_FIXTURES: dict[str, type[m.Model]] = {
    "tracks.json": m.TrackList,
    "job.running.json": m.Job,
    "job.failed.json": m.Job,
    "jobs.json": m.JobList,
    "create-job.accepted.json": m.CreateJobResponse,
    "create-job.existing.json": m.CreateJobResponse,
    "upload.json": m.UploadResponse,
    "lyrics-update.json": m.LyricsUpdate,
    "realign.json": m.RealignRequest,
    "session.json": m.SessionInfo,
    "settings.json": m.Settings,
    "health.json": m.Health,
    "error.json": m.ApiError,
    "doctor.json": m.DoctorReport,
}


def test_rest_and_request_fixtures_are_valid() -> None:
    on_disk = {p.name for p in (FIXTURES_DIR / "rest").glob("*.json")}
    assert on_disk == set(REST_FIXTURES)
    for name, model in REST_FIXTURES.items():
        raw = json.loads((FIXTURES_DIR / "rest" / name).read_text(encoding="utf-8"))
        assert model.model_validate(raw).to_json_dict() == raw, name
    for path in (FIXTURES_DIR / "requests").glob("job.*.json"):
        m.JobRequest.model_validate_json(path.read_text(encoding="utf-8"))
    for path in (FIXTURES_DIR / "requests").glob("pipeline.*.json"):
        m.PipelineRequest.model_validate_json(path.read_text(encoding="utf-8"))


def test_pipeline_ndjson_fixtures() -> None:
    last_event = {"success": "done", "fallback": "done", "fail-download": "error", "fail-oom": "error"}
    for scenario, expected_last in last_event.items():
        lines = (FIXTURES_DIR / "pipeline" / f"{scenario}.ndjson").read_text(encoding="utf-8").splitlines()
        events = [m.parse_pipeline_event(line) for line in lines]
        assert events[-1].event == expected_last
        assert isinstance(events[0], m.EvStageStart) and events[0].index == 1
    fallback = (FIXTURES_DIR / "pipeline" / "fallback.ndjson").read_text(encoding="utf-8")
    assert "VRAM_FALLBACK" in fallback


def test_wire_form_is_camel_case() -> None:
    track = load_track(FIXTURES_DIR / "tracks" / DEMO_TRACK_ID)
    wire = track.to_json_dict()
    assert {"schemaVersion", "durationSec", "createdAt"} <= set(wire)
    assert "loudnessLufs" in wire["audio"] and "offsetMs" in wire["lyrics"]
    assert m.Track.model_validate(wire) == track
    with pytest.raises(Exception):
        m.Track.model_validate({**wire, "unexpected": 1})


# --------------------------------------------------------------------------- validator


def _demo_doc() -> dict[str, Any]:
    return json.loads((FIXTURES_DIR / "tracks" / DEMO_TRACK_ID / "track.json").read_text(encoding="utf-8"))


def test_validator_catches_broken_rules() -> None:
    doc = _demo_doc()
    doc["lyrics"]["lines"][0]["words"][1]["start"] = doc["lyrics"]["lines"][0]["words"][0]["start"]
    assert any("overlaps" in p for p in validate_track(doc))

    doc = _demo_doc()
    doc["lyrics"]["lines"][2]["start"] += 0.5
    assert any("first word" in p for p in validate_track(doc))

    doc = _demo_doc()
    doc["audio"]["stems"]["lead"]["path"] = "../elsewhere/lead.flac"
    assert any("relative" in p for p in validate_track(doc))

    doc = _demo_doc()
    doc["lyrics"]["status"] = "none"
    assert any("status" in p for p in validate_track(doc))

    doc = _demo_doc()
    doc["audio"]["stems"]["backing"]["path"] = "stems/missing.flac"
    assert any("not found" in p for p in validate_track(doc, track_dir=FIXTURES_DIR / "tracks" / DEMO_TRACK_ID))

    doc = _demo_doc()
    doc["durationSec"] = 99
    assert any("durationSec" in p for p in validate_track(doc, track_dir=FIXTURES_DIR / "tracks" / DEMO_TRACK_ID, check_audio=True))

    doc = _demo_doc()
    del doc["title"]
    assert any(p.startswith("schema:") for p in validate_track(doc))


# --------------------------------------------------------------------------- reference hub


class Peer:
    def __init__(self) -> None:
        self.inbox: list[dict[str, Any]] = []
        self.closed = False

    async def send(self, env: dict[str, Any]) -> None:
        self.inbox.append(env)

    async def close(self) -> None:
        self.closed = True

    def of(self, type_: str) -> list[dict[str, Any]]:
        return [e for e in self.inbox if e["type"] == type_]

    def last(self, type_: str) -> dict[str, Any]:
        found = self.of(type_)
        assert found, f"no {type_} in {[e['type'] for e in self.inbox]}"
        return found[-1]

    def clear(self) -> None:
        self.inbox.clear()


async def _join(hub: Hub, role: str, name: str | None = None, **kwargs: Any) -> tuple[Peer, Any]:
    peer = Peer()
    conn = await hub.join(role=ws.Role(role), send=peer.send, close=peer.close, name=name, **kwargs)
    return peer, conn


def _msg(type_: str, payload: dict[str, Any] | None = None, to: str | None = None, **extra: Any) -> dict[str, Any]:
    return {"v": 1, "type": type_, "to": to, "payload": payload or {}, **extra}


def _sample(type_: str) -> dict[str, Any]:
    return json.loads((FIXTURES_DIR / "ws" / f"{type_}.json").read_text(encoding="utf-8"))["payload"]


def test_hub_join_hello_and_room_state() -> None:
    async def scenario() -> None:
        hub = Hub(now_ms=lambda: 1000)
        host, host_conn = await _join(hub, "host")
        phone, phone_conn = await _join(hub, "phone", "  Sam   the   singer  ")
        hello = phone.last("hello")
        assert hello["from"] == "server" and hello["ts"] == 1000 and hello["to"] == phone_conn.client_id
        ws.Hello.model_validate(hello["payload"])
        assert hello["payload"]["name"] == "Sam the singer"
        room = host.last("room.state")["payload"]
        assert room["hostConnected"] is True and room["hostEpoch"] == 1
        assert [p["clientId"] for p in room["phones"]] == [phone_conn.client_id]
        assert phone.of("queue.state"), "queue is replayed on join"
        assert host_conn.client_id != phone_conn.client_id

    asyncio.run(scenario())


def test_hub_routing_and_permissions() -> None:
    async def scenario() -> None:
        hub = Hub()
        host, host_conn = await _join(hub, "host")
        phone, phone_conn = await _join(hub, "phone", "Sam")
        other, _ = await _join(hub, "phone", "Kim")
        for peer in (host, phone, other):
            peer.clear()

        # phone -> host command; the server stamps `from` and ignores a spoofed one
        await hub.receive(phone_conn, _msg("playback.command", {"action": "pause"}, **{"from": "cli_spoofed0"}))
        delivered = host.last("playback.command")
        assert delivered["from"] == phone_conn.client_id and delivered["to"] == host_conn.client_id
        assert delivered["payload"] == {"action": "pause", "positionSec": None}
        assert not other.inbox

        # a phone may not publish playback state
        await hub.receive(phone_conn, _msg("playback.state", _sample("playback.state")))
        assert phone.last("error")["payload"]["code"] == "FORBIDDEN"

        # host state goes to everyone else, is cached, and is replayed to late joiners
        await hub.receive(host_conn, _msg("playback.state", _sample("playback.state")))
        await hub.receive(host_conn, _msg("mixer.state", _sample("mixer.state")))
        assert phone.last("playback.state")["from"] == host_conn.client_id
        assert other.last("mixer.state")["payload"]["micMonitor"] is True
        assert not host.of("playback.state")
        late, _ = await _join(hub, "phone", "Late")
        assert late.last("playback.state")["payload"]["status"] == "playing"
        assert late.of("mixer.state")
        assert hub.cached("playback.state")["trackId"] == DEMO_TRACK_ID

        # invalid payloads are rejected with the offending type
        await hub.receive(phone_conn, _msg("mixer.command", {"path": "stems.drums", "value": 1}))
        error = phone.last("error")["payload"]
        assert error["code"] == "VALIDATION_ERROR" and error["replyTo"] == "mixer.command"
        await hub.receive(phone_conn, _msg("no.such.type"))
        assert phone.last("error")["payload"]["code"] == "UNKNOWN_TYPE"
        await hub.receive(phone_conn, "not an object")
        assert phone.last("error")["payload"]["code"] == "BAD_REQUEST"

        # time sync
        await hub.receive(phone_conn, _msg("time.ping", {"t0": 5.5}))
        assert phone.last("time.pong")["payload"]["t0"] == 5.5

    asyncio.run(scenario())


def test_hub_rtc_signaling_and_mdns_rewrite() -> None:
    async def scenario() -> None:
        hub = Hub(lan_ip="192.168.1.20")
        host, host_conn = await _join(hub, "host", is_loopback=True)
        phone, phone_conn = await _join(hub, "phone", "Sam")

        await hub.receive(phone_conn, _msg("rtc.offer", {"connId": 1, "sdp": "offer-sdp"}))
        offer = host.last("rtc.offer")
        assert offer["from"] == phone_conn.client_id and offer["payload"]["iceRestart"] is False
        assert host.last("room.state")["payload"]["phones"][0]["mic"] == "connecting"

        mdns = "0a1b2c3d-1111-2222-3333-444455556666.local"
        await hub.receive(host_conn, _msg("rtc.answer", {"connId": 1, "sdp": f"c=IN IP4 {mdns}\r\na=ptime:10"}, to=phone_conn.client_id))
        assert phone.last("rtc.answer")["payload"]["sdp"] == "c=IN IP4 192.168.1.20\r\na=ptime:10"

        candidate = {"candidate": f"candidate:1 1 udp 2113937151 {mdns} 51234 typ host", "sdpMid": "0", "sdpMLineIndex": 0, "usernameFragment": None}
        await hub.receive(host_conn, _msg("rtc.ice", {"connId": 1, "candidate": candidate}, to=phone_conn.client_id))
        assert "192.168.1.20 51234" in phone.last("rtc.ice")["payload"]["candidate"]["candidate"]

        # phone candidates are passed through untouched; null marks the end
        await hub.receive(phone_conn, _msg("rtc.ice", {"connId": 1, "candidate": {**candidate, "candidate": f"candidate:9 1 udp 1 {mdns} 9 typ host"}}))
        assert mdns in host.last("rtc.ice")["payload"]["candidate"]["candidate"]
        await hub.receive(phone_conn, _msg("rtc.ice", {"connId": 1, "candidate": None}))
        assert host.last("rtc.ice")["payload"]["candidate"] is None

        # the host must name the phone it is answering
        await hub.receive(host_conn, _msg("rtc.answer", {"connId": 1, "sdp": "x"}))
        assert host.last("error")["payload"]["code"] == "NOT_FOUND"

        await hub.receive(phone_conn, _msg("mic.state", {"status": "live", "muted": False, "constraints": None}))
        assert host.last("room.state")["payload"]["phones"][0]["mic"] == "live"
        assert host.last("mic.state")["from"] == phone_conn.client_id

        # high-rate messages vanish quietly when nobody can receive them
        host.clear()
        await hub.receive(host_conn, _msg("mic.level", {"rms": 0.1, "peak": 0.2, "clipping": False, "latencyMs": None}, to="cli_nobody00"))
        assert not host.of("error")

    asyncio.run(scenario())


def test_hub_without_mdns_rewrite_for_remote_host() -> None:
    async def scenario() -> None:
        hub = Hub(lan_ip="192.168.1.20")
        _, host_conn = await _join(hub, "host", is_loopback=False)
        phone, phone_conn = await _join(hub, "phone")
        mdns = "0a1b2c3d-1111-2222-3333-444455556666.local"
        await hub.receive(host_conn, _msg("rtc.answer", {"connId": 1, "sdp": mdns}, to=phone_conn.client_id))
        assert phone.last("rtc.answer")["payload"]["sdp"] == mdns

    asyncio.run(scenario())


def test_hub_microphone_limit() -> None:
    async def scenario() -> None:
        hub = Hub(max_mics=2)
        host, _ = await _join(hub, "host")
        phones = [await _join(hub, "phone", f"P{i}") for i in range(3)]
        for peer, conn in phones[:2]:
            await hub.receive(conn, _msg("rtc.offer", {"connId": 1, "sdp": "s"}))
        third_peer, third_conn = phones[2]
        await hub.receive(third_conn, _msg("rtc.offer", {"connId": 1, "sdp": "s"}))
        error = third_peer.last("error")["payload"]
        assert error["code"] == "ROOM_FULL" and error["replyTo"] == "rtc.offer"
        assert len(host.of("rtc.offer")) == 2

        # score-only still needs a slot; freeing one lets the third phone in
        await hub.receive(third_conn, _msg("mic.state", {"status": "score_only"}))
        assert third_peer.last("error")["payload"]["replyTo"] == "mic.state"
        await hub.receive(phones[0][1], _msg("mic.state", {"status": "off"}))
        await hub.receive(third_conn, _msg("rtc.offer", {"connId": 2, "sdp": "s"}))
        assert len(host.of("rtc.offer")) == 3

    asyncio.run(scenario())


def test_hub_queue() -> None:
    async def scenario() -> None:
        changes: list[int] = []
        titles = {DEMO_TRACK_ID: ("Demo song", "The Test Tones"), DEMO_INSTRUMENTAL_TRACK_ID: ("Other", None)}
        hub = Hub(track_lookup=titles.get, on_queue_changed=lambda items: changes.append(len(items)))
        host, host_conn = await _join(hub, "host")
        phone, phone_conn = await _join(hub, "phone", "Sam")

        await hub.receive(phone_conn, _msg("queue.command", {"action": "add", "trackId": DEMO_TRACK_ID}))
        await hub.receive(host_conn, _msg("queue.command", {"action": "add", "trackId": DEMO_INSTRUMENTAL_TRACK_ID}))
        items = phone.last("queue.state")["payload"]["items"]
        assert [i["title"] for i in items] == ["Demo song", "Other"]
        assert items[0]["requestedBy"] == "Sam" and items[1]["requestedBy"] == "Host"
        assert host.last("queue.state")["payload"]["items"] == items, "the sender sees the new queue too"

        await hub.receive(phone_conn, _msg("queue.command", {"action": "move", "queueId": items[1]["queueId"], "toIndex": 0}))
        assert [i["title"] for i in host.last("queue.state")["payload"]["items"]] == ["Other", "Demo song"]

        await hub.receive(phone_conn, _msg("queue.command", {"action": "add", "trackId": "trk_missing00001"}))
        assert phone.last("error")["payload"]["code"] == "NOT_FOUND"
        await hub.receive(phone_conn, _msg("queue.command", {"action": "remove", "queueId": "q_nothere0"}))
        assert phone.last("error")["payload"]["code"] == "NOT_FOUND"

        await hub.remove_track_from_queue(DEMO_INSTRUMENTAL_TRACK_ID)
        assert [i["title"] for i in host.last("queue.state")["payload"]["items"]] == ["Demo song"]
        await hub.receive(host_conn, _msg("queue.command", {"action": "clear"}))
        assert host.last("queue.state")["payload"]["items"] == []
        assert changes == [1, 2, 2, 1, 0]

    asyncio.run(scenario())


def test_hub_disconnects_and_replacement() -> None:
    async def scenario() -> None:
        hub = Hub()
        host, host_conn = await _join(hub, "host")
        phone, phone_conn = await _join(hub, "phone", "Sam")
        await hub.receive(phone_conn, _msg("rtc.offer", {"connId": 1, "sdp": "s"}))

        # a second host page takes over
        new_host, new_host_conn = await _join(hub, "host")
        assert host.last("error")["payload"]["code"] == "HOST_REPLACED" and host.closed
        hangup = phone.last("rtc.hangup")
        assert hangup["payload"] == {"connId": None, "reason": "host_left"}
        room = phone.last("room.state")["payload"]
        assert room["hostEpoch"] == 2 and room["phones"][0]["mic"] == "off"
        await hub.leave(host_conn)  # the old socket closing later must not disturb the new host
        assert hub.host is new_host_conn

        # the phone reconnects with the same id: the old socket is closed, the host is told
        await hub.receive(phone_conn, _msg("rtc.offer", {"connId": 2, "sdp": "s"}))
        phone2, phone2_conn = await _join(hub, "phone", "Sam", client_id=phone_conn.client_id)
        assert phone2_conn.client_id == phone_conn.client_id and phone.closed
        assert phone.last("error")["payload"]["code"] == "CLIENT_REPLACED"
        assert new_host.last("rtc.hangup")["from"] == phone_conn.client_id
        await hub.receive(phone_conn, _msg("playback.command", {"action": "play"}))  # stale socket: ignored
        assert not new_host.of("playback.command")

        # phone leaves, then host leaves
        await hub.leave(phone2_conn)
        assert new_host.last("rtc.hangup")["payload"]["reason"] == "peer_left"
        assert new_host.last("room.state")["payload"]["phones"] == []
        phone3, phone3_conn = await _join(hub, "phone", "Kim")
        await hub.leave(new_host_conn)
        assert phone3.last("room.state")["payload"]["hostConnected"] is False
        await hub.receive(phone3_conn, _msg("playback.command", {"action": "play"}))
        assert phone3.last("error")["payload"]["code"] == "NO_HOST"
        await hub.receive(phone3_conn, _msg("pitch.frames", _sample("pitch.frames")))
        assert phone3.last("error")["payload"]["replyTo"] == "playback.command", "droppable messages give no error"

    asyncio.run(scenario())


def test_hub_survives_a_dead_socket() -> None:
    async def scenario() -> None:
        hub = Hub()

        async def broken(_: dict[str, Any]) -> None:
            raise ConnectionError("gone")

        await hub.join(role=ws.Role.PHONE, send=broken)
        host, host_conn = await _join(hub, "host")
        await hub.receive(host_conn, _msg("playback.state", _sample("playback.state")))
        await hub.broadcast("tracks.changed", ws.TracksChanged(reason="added", track_id=DEMO_TRACK_ID))
        assert host.last("tracks.changed")["payload"]["reason"] == "added"

    asyncio.run(scenario())


# --------------------------------------------------------------------------- fake pipeline CLI


def _run_fake(tmp_path: Path, scenario: str, timeout: float = 30) -> subprocess.CompletedProcess[str]:
    request = m.PipelineRequest.model_validate_json((FIXTURES_DIR / "requests" / "pipeline.upload.json").read_text(encoding="utf-8"))
    request_path = tmp_path / "request.json"
    request_path.write_text(request.to_json_str(), encoding="utf-8")
    env = {**os.environ, "KARAOKE_FAKE_SCENARIO": scenario, "KARAOKE_FAKE_STEP_SEC": "0"}
    return subprocess.run(
        [sys.executable, "-m", "karaoke_contracts.fake_pipeline", "run", "--request", str(request_path), "--workdir", str(tmp_path / "out dir")],
        capture_output=True, text=True, env=env, timeout=timeout,
    )


def test_fake_pipeline_success(tmp_path: Path) -> None:
    result = _run_fake(tmp_path, "success")
    assert result.returncode == 0, result.stderr
    events = [m.parse_pipeline_event(line) for line in result.stdout.splitlines()]
    assert isinstance(events[-1], m.EvDone) and events[-1].track_id == "trk_fixture00002"
    workdir = tmp_path / "out dir"
    track = load_track(workdir)
    assert track.id == "trk_fixture00002" and track.source.kind == "upload"
    assert validate_track(track, track_dir=workdir, check_audio=True) == []


def test_fake_pipeline_failures(tmp_path: Path) -> None:
    oom = _run_fake(tmp_path, "fail-oom")
    assert oom.returncode == 1
    last = m.parse_pipeline_event(oom.stdout.splitlines()[-1])
    assert isinstance(last, m.EvError) and last.code is m.ErrorCode.GPU_OOM and last.retryable
    assert not (tmp_path / "out dir" / "track.json").exists()

    crash = _run_fake(tmp_path, "crash")
    assert crash.returncode == 3
    with pytest.raises(Exception):
        m.parse_pipeline_event(crash.stdout.splitlines()[-1])


def test_fake_pipeline_sets_video_id_and_realign_keeps_the_track(tmp_path: Path) -> None:
    from karaoke_contracts.fake_pipeline import materialize_track

    request = m.PipelineRequest(
        track_id="trk_fixture00003",
        job=m.JobRequest(source=m.YoutubeSource(url="https://www.youtube.com/watch?v=abcDEF12_-x&t=10")),
        models_dir=str(tmp_path / "models"),
    )
    first = materialize_track(request, tmp_path / "t")
    assert first.source.video_id == "abcDEF12_-x" and first.lyrics.revision == 0
    for url, expected in (("https://youtu.be/abcDEF12_-x", "abcDEF12_-x"), ("https://example.invalid/x", None)):
        request.job.source.url = url
        assert materialize_track(request, tmp_path / "other").source.video_id == expected

    # A re-align run changes only the lyrics revision of the track that is already there.
    edited = first.model_copy(update={"title": "Edited by the user"})
    (tmp_path / "t" / "track.json").write_text(edited.to_json_str(), encoding="utf-8")
    request.only_stages = [m.Stage.LYRICS, m.Stage.FINALIZE]
    again = materialize_track(request, tmp_path / "t")
    assert again.title == "Edited by the user" and again.lyrics.revision == 1
    assert load_track(tmp_path / "t").lyrics.revision == 1


def test_mock_hub_qr_is_a_standalone_svg(client: Any) -> None:
    svg = client.get("/api/session").json()["joinQrSvg"]
    assert svg.lstrip().startswith("<svg") and 'xmlns="http://www.w3.org/2000/svg"' in svg and "viewBox" in svg


def test_fake_pipeline_doctor() -> None:
    result = subprocess.run([sys.executable, "-m", "karaoke_contracts.fake_pipeline", "doctor"], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0
    assert m.DoctorReport.model_validate_json(result.stdout).ok


# --------------------------------------------------------------------------- mock hub


@pytest.fixture()
def client():
    from fastapi.testclient import TestClient

    from karaoke_contracts.mock_hub import create_app

    with TestClient(create_app(step_sec=0.0)) as test_client:
        yield test_client


def _wait_for_job(client: Any, job_id: str, statuses: set[str], timeout: float = 10) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in statuses:
            return job
        time.sleep(0.02)
    raise AssertionError(f"job stayed {job['status']}")


def test_mock_hub_library_and_media(client: Any) -> None:
    tracks = m.TrackList.model_validate(client.get("/api/tracks").json()).tracks
    assert {t.id for t in tracks} == {DEMO_TRACK_ID, DEMO_INSTRUMENTAL_TRACK_ID}
    track = m.Track.model_validate(client.get(f"/api/tracks/{DEMO_TRACK_ID}").json())
    assert len(track.lyrics.lines) == 7

    full = client.get(f"/media/{DEMO_TRACK_ID}/{track.audio.stems.lead.path}")
    assert full.status_code == 200 and full.content[:4] == b"fLaC"
    part = client.get(f"/media/{DEMO_TRACK_ID}/{track.audio.stems.lead.path}", headers={"Range": "bytes=0-3"})
    assert part.status_code == 206 and part.content == b"fLaC"

    missing = client.get("/api/tracks/trk_missing00001")
    assert missing.status_code == 404 and m.ApiError.model_validate(missing.json()).error.code is m.ErrorCode.NOT_FOUND
    assert client.get(f"/media/{DEMO_TRACK_ID}/../../pyproject.toml").status_code == 404
    for path, model in (("/api/session", m.SessionInfo), ("/api/health", m.Health), ("/api/settings", m.Settings)):
        model.model_validate(client.get(path).json())


def test_mock_hub_job_lifecycle(client: Any) -> None:
    body = json.loads((FIXTURES_DIR / "requests" / "job.youtube.json").read_text(encoding="utf-8"))
    accepted = client.post("/api/jobs", json=body)
    assert accepted.status_code == 202
    job_id = m.CreateJobResponse.model_validate(accepted.json()).job.id
    done = _wait_for_job(client, job_id, {"completed"})
    assert done["progress"] == 1.0
    new_track = m.Track.model_validate(client.get(f"/api/tracks/{done['trackId']}").json())
    assert client.get(f"/media/{new_track.id}/{new_track.audio.stems.instrumental.path}").status_code == 200

    failing = {**body, "source": {"kind": "youtube", "url": "https://youtu.be/fail-oom"}}
    failed_id = client.post("/api/jobs", json=failing).json()["job"]["id"]
    failed = _wait_for_job(client, failed_id, {"failed"})
    assert failed["error"]["code"] == "GPU_OOM" and failed["error"]["retryable"] is True

    hanging = {**body, "source": {"kind": "youtube", "url": "https://youtu.be/hang"}}
    hang_id = client.post("/api/jobs", json=hanging).json()["job"]["id"]
    _wait_for_job(client, hang_id, {"running"})
    assert client.delete(f"/api/jobs/{hang_id}").json()["status"] == "cancelled"

    bad = client.post("/api/jobs", json={"source": {"kind": "youtube"}})
    assert bad.status_code == 422 and bad.json()["error"]["code"] == "VALIDATION_ERROR"


def test_mock_hub_lyrics_edit(client: Any) -> None:
    update = json.loads((FIXTURES_DIR / "rest" / "lyrics-update.json").read_text(encoding="utf-8"))
    ok = client.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert ok.status_code == 200 and ok.json()["lyrics"]["revision"] == 1 and ok.json()["lyrics"]["offsetMs"] == -40
    conflict = client.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert conflict.status_code == 409 and conflict.json()["error"]["code"] == "CONFLICT"


def test_mock_hub_websocket_relay(client: Any) -> None:
    with client.websocket_connect("/ws?role=host") as host, client.websocket_connect("/ws?role=phone&name=Sam") as phone:
        def read_until(socket: Any, type_: str) -> dict[str, Any]:
            for _ in range(20):
                env = socket.receive_json()
                if env["type"] == type_:
                    return env
            raise AssertionError(f"no {type_}")

        hello = read_until(phone, "hello")
        phone_id = hello["payload"]["clientId"]
        assert hello["payload"]["role"] == "phone" and hello["payload"]["room"]["hostConnected"] is True

        phone.send_json(_msg("mixer.command", {"path": "micMonitor", "value": False}))
        command = read_until(host, "mixer.command")
        assert command["from"] == phone_id and command["payload"] == {"path": "micMonitor", "value": False}

        phone.send_text("{not json")
        assert read_until(phone, "error")["payload"]["code"] == "BAD_REQUEST"

        phone.send_json(_msg("queue.command", {"action": "add", "trackId": DEMO_TRACK_ID}))
        assert read_until(host, "queue.state")["payload"]["items"][0]["requestedBy"] == "Sam"
