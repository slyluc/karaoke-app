"""B2: library scan, tracks, media with Range, lyrics edit, delete, uploads."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

import pytest
from karaoke_contracts import models as m
from karaoke_contracts.paths import DEMO_INSTRUMENTAL_TRACK_ID, DEMO_TRACK_ID, FIXTURES_DIR
from karaoke_contracts.validate import validate_track

from karaoke_server.uploads import safe_filename
from karaoke_server.youtube import extract_video_id, normalize_url

from .conftest import Harness

LEAD = f"/media/{DEMO_TRACK_ID}/stems/lead.flac"


@pytest.fixture()
def lib(make_server: Callable[..., Harness]) -> Harness:
    """A started server whose library holds the two fixture tracks."""
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    server.install_track(DEMO_INSTRUMENTAL_TRACK_ID)
    return server.start()


def lyrics_update() -> dict[str, Any]:
    return json.loads((FIXTURES_DIR / "rest" / "lyrics-update.json").read_text(encoding="utf-8"))


# --------------------------------------------------------------------------- scan, list, get


def test_library_is_scanned_at_start_newest_first(lib: Harness) -> None:
    tracks = m.TrackList.model_validate(lib.local.get("/api/tracks").json()).tracks
    assert [t.id for t in tracks] == [DEMO_TRACK_ID, DEMO_INSTRUMENTAL_TRACK_ID]  # 12:00 before 11:00
    assert tracks[0].lyrics_status is m.LyricsStatus.ALIGNED and tracks[0].has_backing and tracks[0].has_pitch
    assert tracks[1].lyrics_status is m.LyricsStatus.NONE and not tracks[1].has_backing and not tracks[1].has_pitch

    track = m.Track.model_validate(lib.local.get(f"/api/tracks/{DEMO_TRACK_ID}").json())
    assert len(track.lyrics.lines) == 7 and track.audio.stems.backing is not None


def test_scan_skips_broken_and_unfinished_directories(make_server: Callable[..., Harness]) -> None:
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    library = server.config.library_dir

    # a stem is missing
    broken = server.install_track(DEMO_TRACK_ID, "trk_broken000001")
    (library / broken / "stems" / "lead.flac").unlink()
    # the manifest claims another id
    server.install_track(DEMO_TRACK_ID, "trk_wrongid00001")
    manifest = library / "trk_wrongid00001" / "track.json"
    manifest.write_text(manifest.read_text(encoding="utf-8").replace("trk_wrongid00001", DEMO_TRACK_ID), encoding="utf-8")
    # not JSON at all
    (library / "trk_garbage00001").mkdir()
    (library / "trk_garbage00001" / "track.json").write_text("{nope", encoding="utf-8")
    # a job that never finished, and things that are not tracks
    (library / "trk_unfinished01" / "work").mkdir(parents=True)
    (library / "not-a-track").mkdir()
    (library / "notes.txt").write_text("hello", encoding="utf-8")

    server.start()
    assert [t["id"] for t in server.local.get("/api/tracks").json()["tracks"]] == [DEMO_TRACK_ID]
    assert (library / broken).is_dir(), "broken directories are left alone, not deleted"


def test_unknown_tracks_answer_404(lib: Harness) -> None:
    for track_id in ("trk_missing00001", "nonsense", "trk_UPPER0000001"):
        response = lib.local.get(f"/api/tracks/{track_id}")
        assert response.status_code == 404, track_id
        assert m.ApiError.model_validate(response.json()).error.code is m.ErrorCode.NOT_FOUND


# --------------------------------------------------------------------------- media


def test_media_whole_file(lib: Harness) -> None:
    on_disk = (lib.config.library_dir / DEMO_TRACK_ID / "stems" / "lead.flac").read_bytes()
    response = lib.local.get(LEAD)
    assert response.status_code == 200 and response.content == on_disk
    assert response.headers["content-type"] == "audio/flac"
    assert response.headers["accept-ranges"] == "bytes"
    assert int(response.headers["content-length"]) == len(on_disk)

    head = lib.local.head(LEAD)
    assert head.status_code == 200 and head.content == b"" and int(head.headers["content-length"]) == len(on_disk)

    pitch = lib.local.get(f"/media/{DEMO_TRACK_ID}/pitch.json")
    assert pitch.status_code == 200 and pitch.headers["content-type"] == "application/json"
    m.PitchData.model_validate(pitch.json())


def test_media_ranges(lib: Harness) -> None:
    on_disk = (lib.config.library_dir / DEMO_TRACK_ID / "stems" / "lead.flac").read_bytes()
    size = len(on_disk)

    first = lib.local.get(LEAD, headers={"Range": "bytes=0-3"})
    assert first.status_code == 206 and first.content == b"fLaC"
    assert first.headers["content-range"] == f"bytes 0-3/{size}" and first.headers["content-length"] == "4"

    middle = lib.local.get(LEAD, headers={"Range": "bytes=1000-70999"})
    assert middle.status_code == 206 and middle.content == on_disk[1000:71000]

    tail = lib.local.get(LEAD, headers={"Range": "bytes=-10"})
    assert tail.status_code == 206 and tail.content == on_disk[-10:]
    assert tail.headers["content-range"] == f"bytes {size - 10}-{size - 1}/{size}"

    open_ended = lib.local.get(LEAD, headers={"Range": f"bytes={size - 5}-"})
    assert open_ended.status_code == 206 and open_ended.content == on_disk[-5:]

    clamped = lib.local.get(LEAD, headers={"Range": f"bytes={size - 5}-{size + 500}"})
    assert clamped.status_code == 206 and clamped.content == on_disk[-5:]

    beyond = lib.local.get(LEAD, headers={"Range": f"bytes={size}-"})
    assert beyond.status_code == 416 and beyond.headers["content-range"] == f"bytes */{size}"
    m.ApiError.model_validate(beyond.json())

    for ignored in ("bytes=0-3,10-12", "lines=1-2", "bytes=abc"):
        whole = lib.local.get(LEAD, headers={"Range": ignored})
        assert whole.status_code == 200 and len(whole.content) == size, ignored


def test_media_conditional_requests(lib: Harness) -> None:
    whole = lib.local.get(LEAD)
    etag = whole.headers["etag"]
    assert lib.local.get(LEAD, headers={"If-None-Match": etag}).status_code == 304
    fresh = lib.local.get(LEAD, headers={"Range": "bytes=0-3", "If-Range": etag})
    assert fresh.status_code == 206
    changed = lib.local.get(LEAD, headers={"Range": "bytes=0-3", "If-Range": '"something-else"'})
    assert changed.status_code == 200 and len(changed.content) == len(whole.content)


def test_media_serves_nothing_outside_the_track(lib: Harness) -> None:
    track_dir = lib.config.library_dir / DEMO_TRACK_ID
    (track_dir / "request.json").write_text("{}", encoding="utf-8")
    (track_dir / "work").mkdir()
    (track_dir / "work" / "source.wav").write_bytes(b"RIFF")
    (track_dir / ".hidden").write_text("x", encoding="utf-8")
    (lib.config.data_dir / "secret.txt").write_text("secret", encoding="utf-8")

    for path in (
        "../../secret.txt",
        "..%2F..%2Fsecret.txt",
        "%2e%2e/%2e%2e/secret.txt",
        "stems/../../../secret.txt",
        "..\\..\\secret.txt",
        "C:/Windows/win.ini",
        "request.json",
        "REQUEST.JSON",
        "request.json.",
        "work/source.wav",
        "Work/source.wav",
        ".hidden",
        "stems",
        "stems/nothing.flac",
        "",
    ):
        response = lib.local.get(f"/media/{DEMO_TRACK_ID}/{path}")
        assert response.status_code == 404, path
    assert lib.local.get("/media/trk_missing00001/stems/lead.flac").status_code == 404


def test_media_access_rule(lib: Harness) -> None:
    assert lib.client().get(LEAD).status_code == 401
    assert lib.phone().get(LEAD, headers={"Range": "bytes=0-3"}).content == b"fLaC"
    assert lib.client().get(f"{LEAD}?t={lib.token}").status_code == 200, "media elements pass the token as ?t="
    assert lib.client().get(f"{LEAD}?t=wrong").status_code == 401


# --------------------------------------------------------------------------- lyrics edit


def test_lyrics_edit_bumps_revision_and_keeps_the_original(lib: Harness) -> None:
    spy = lib.spy()
    track_dir = lib.config.library_dir / DEMO_TRACK_ID
    before = m.Track.model_validate_json((track_dir / "track.json").read_text(encoding="utf-8"))
    update = lyrics_update()
    update["lines"][0]["words"][0]["text"] = "Checking"
    update["lines"][0]["text"] = "Checking one two three"

    saved = lib.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert saved.status_code == 200
    track = m.Track.model_validate(saved.json())
    assert track.lyrics.revision == 1 and track.lyrics.offset_ms == -40
    assert track.lyrics.lines[0].words[0].text == "Checking"
    assert track.lyrics.status is m.LyricsStatus.ALIGNED

    # on disk: the new manifest is valid, and the first version is kept
    on_disk = json.loads((track_dir / "track.json").read_text(encoding="utf-8"))
    assert on_disk == saved.json()
    assert validate_track(on_disk, track_dir=track_dir) == []
    original = m.Lyrics.model_validate_json((track_dir / "lyrics.original.json").read_text(encoding="utf-8"))
    assert original == before.lyrics and original.revision == 0
    assert not list(track_dir.glob("*.tmp")), "no temporary file is left behind"

    assert lib.local.get(f"/api/tracks/{DEMO_TRACK_ID}").json()["lyrics"]["revision"] == 1
    changed = spy.wait_for("tracks.changed")
    assert changed[-1]["payload"] == {"reason": "updated", "trackId": DEMO_TRACK_ID} and changed[-1]["from"] == "server"

    # the same edit again is based on a stale revision
    stale = lib.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert stale.status_code == 409
    error = m.ApiError.model_validate(stale.json()).error
    assert error.code is m.ErrorCode.CONFLICT and error.details["currentRevision"] == 1

    # a second edit does not overwrite the backup of the first version
    update["baseRevision"], update["offsetMs"] = 1, 120
    second = lib.phone().put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert second.status_code == 200 and second.json()["lyrics"]["revision"] == 2
    again = m.Lyrics.model_validate_json((track_dir / "lyrics.original.json").read_text(encoding="utf-8"))
    assert again == before.lyrics


def test_lyrics_edit_rejects_lines_that_break_the_rules(lib: Harness) -> None:
    track_dir = lib.config.library_dir / DEMO_TRACK_ID
    before = (track_dir / "track.json").read_text(encoding="utf-8")

    update = lyrics_update()
    update["lines"][1]["words"][1]["start"] = update["lines"][1]["words"][0]["start"]  # words overlap
    refused = lib.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=update)
    assert refused.status_code == 422
    error = m.ApiError.model_validate(refused.json()).error
    assert error.code is m.ErrorCode.VALIDATION_ERROR
    assert "Line 2, word 2" in error.message and "overlaps" in error.message
    assert error.details["problems"]

    wrong_shape = lib.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json={"baseRevision": 0, "lines": "all of them"})
    assert wrong_shape.status_code == 422 and wrong_shape.json()["error"]["details"]["errors"][0]["field"] == "lines"

    assert (track_dir / "track.json").read_text(encoding="utf-8") == before, "a refused edit changes nothing"
    assert not (track_dir / "lyrics.original.json").exists()
    assert lib.local.put("/api/tracks/trk_missing00001/lyrics", json=lyrics_update()).status_code == 404


def test_lyrics_can_be_added_to_and_removed_from_a_track(lib: Harness) -> None:
    url = f"/api/tracks/{DEMO_INSTRUMENTAL_TRACK_ID}/lyrics"
    line = {
        "id": "l1", "start": 1.0, "end": 2.0, "text": "Hello there",
        "words": [
            {"text": "Hello", "start": 1.0, "end": 1.4, "confidence": None},
            {"text": "there", "start": 1.5, "end": 2.0, "confidence": None},
        ],
    }
    added = lib.local.put(url, json={"baseRevision": 0, "offsetMs": 0, "lines": [line]})
    assert added.status_code == 200
    lyrics = added.json()["lyrics"]
    assert (lyrics["status"], lyrics["source"], lyrics["revision"]) == ("aligned", "provided", 1)
    assert lib.local.get("/api/tracks").json()["tracks"][1]["lyricsStatus"] == "aligned"

    too_late = dict(line, start=7.5, end=9.5, words=[{"text": "Late", "start": 7.5, "end": 9.5, "confidence": None}])
    refused = lib.local.put(url, json={"baseRevision": 1, "offsetMs": 0, "lines": [too_late]})
    assert refused.status_code == 422 and "ends after the track does" in refused.json()["error"]["message"]

    cleared = lib.local.put(url, json={"baseRevision": 1, "offsetMs": 0, "lines": []})
    assert cleared.status_code == 200
    assert (cleared.json()["lyrics"]["status"], cleared.json()["lyrics"]["source"]) == ("none", "none")
    assert cleared.json()["lyrics"]["revision"] == 2


def test_lyrics_edits_survive_a_restart(lib: Harness) -> None:
    assert lib.local.put(f"/api/tracks/{DEMO_TRACK_ID}/lyrics", json=lyrics_update()).status_code == 200
    lib.restart()
    lyrics = lib.local.get(f"/api/tracks/{DEMO_TRACK_ID}").json()["lyrics"]
    assert lyrics["revision"] == 1 and lyrics["offsetMs"] == -40


# --------------------------------------------------------------------------- delete


def test_delete_track_is_local_only_and_removes_the_files(lib: Harness) -> None:
    spy = lib.spy()
    track_dir = lib.config.library_dir / DEMO_INSTRUMENTAL_TRACK_ID

    refused = lib.phone().delete(f"/api/tracks/{DEMO_INSTRUMENTAL_TRACK_ID}")
    assert refused.status_code == 403 and refused.json()["error"]["code"] == "FORBIDDEN"
    assert lib.client().delete(f"/api/tracks/{DEMO_INSTRUMENTAL_TRACK_ID}").status_code == 401
    assert track_dir.is_dir()

    # put both tracks in the queue, then delete one of them
    async def queue_both() -> None:
        for track_id in (DEMO_TRACK_ID, DEMO_INSTRUMENTAL_TRACK_ID):
            await lib.state.hub.receive(spy.conn, {"v": 1, "type": "queue.command", "to": None, "payload": {"action": "add", "trackId": track_id}})

    lib.call(queue_both)
    assert len(spy.wait_for("queue.state", 3)[-1]["payload"]["items"]) == 2

    deleted = lib.local.delete(f"/api/tracks/{DEMO_INSTRUMENTAL_TRACK_ID}")
    assert deleted.status_code == 200 and deleted.json() == {}
    assert not track_dir.exists()
    assert lib.local.get(f"/api/tracks/{DEMO_INSTRUMENTAL_TRACK_ID}").status_code == 404
    assert lib.local.get(f"/media/{DEMO_INSTRUMENTAL_TRACK_ID}/stems/lead.flac").status_code == 404
    assert [t["id"] for t in lib.local.get("/api/tracks").json()["tracks"]] == [DEMO_TRACK_ID]

    assert [i["trackId"] for i in spy.of("queue.state")[-1]["payload"]["items"]] == [DEMO_TRACK_ID]
    assert spy.wait_for("tracks.changed")[-1]["payload"] == {"reason": "deleted", "trackId": DEMO_INSTRUMENTAL_TRACK_ID}

    assert lib.local.delete(f"/api/tracks/{DEMO_INSTRUMENTAL_TRACK_ID}").status_code == 404
    lib.restart()
    assert [t["id"] for t in lib.local.get("/api/tracks").json()["tracks"]] == [DEMO_TRACK_ID]


def test_a_half_finished_delete_is_completed_at_the_next_start(make_server: Callable[..., Harness]) -> None:
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    (server.config.library_dir / DEMO_TRACK_ID / ".deleted").write_text("", encoding="utf-8")
    server.start()
    assert server.local.get("/api/tracks").json()["tracks"] == []
    assert not (server.config.library_dir / DEMO_TRACK_ID).exists()


# --------------------------------------------------------------------------- uploads


def test_upload_stores_the_file(server: Harness) -> None:
    audio = (FIXTURES_DIR / "audio" / "demo_mix.flac").read_bytes()
    response = server.phone().post("/api/uploads", files={"file": ("My Song (live).flac", audio, "audio/flac")})
    assert response.status_code == 200
    upload = m.UploadResponse.model_validate(response.json())
    assert upload.filename == "My Song (live).flac" and upload.size_bytes == len(audio)
    stored = server.config.uploads_dir / upload.upload_id / upload.filename
    assert stored.read_bytes() == audio
    assert server.state.uploads.path_of(upload.upload_id) == stored


def test_upload_file_names_are_made_safe(server: Harness) -> None:
    response = server.local.post("/api/uploads", files={"file": ("..\\..\\evil: name?.flac", b"fLaC1234", "audio/flac")})
    assert response.status_code == 200
    upload = m.UploadResponse.model_validate(response.json())
    assert upload.filename == "evil_ name_.flac"
    folder = server.config.uploads_dir / upload.upload_id
    assert [p.name for p in folder.iterdir()] == ["evil_ name_.flac"]
    assert sorted(p.name for p in server.config.uploads_dir.iterdir()) == [upload.upload_id], "nothing escaped the folder"


def test_upload_problems(make_server: Callable[..., Harness]) -> None:
    server = make_server(max_upload_mb=1).start()

    missing = server.local.post("/api/uploads", files={"other": ("a.flac", b"data", "audio/flac")})
    assert missing.status_code == 422 and missing.json()["error"]["code"] == "VALIDATION_ERROR"
    not_multipart = server.local.post("/api/uploads", json={"file": "nope"})
    assert not_multipart.status_code == 422

    empty = server.local.post("/api/uploads", files={"file": ("empty.flac", b"", "audio/flac")})
    assert empty.status_code == 400 and "empty" in empty.json()["error"]["message"]

    big = server.local.post("/api/uploads", files={"file": ("big.flac", b"\0" * (1024 * 1024 + 4096), "audio/flac")})
    assert big.status_code == 400 and "too large" in big.json()["error"]["message"]
    huge = server.local.post("/api/uploads", files={"file": ("huge.flac", b"\0" * (3 * 1024 * 1024), "audio/flac")})
    assert huge.status_code == 400, "rejected from the Content-Length alone"

    assert list(server.config.uploads_dir.iterdir()) == [], "refused uploads leave nothing behind"
    assert server.client().post("/api/uploads", files={"file": ("a.flac", b"data", "audio/flac")}).status_code == 401


# --------------------------------------------------------------------------- small helpers


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        ("song.flac", "song.flac"),
        ("C:\\Users\\me\\Music\\song.mp3", "song.mp3"),
        ("/home/me/../../etc/passwd", "passwd"),
        ("a<b>c:d\"e|f?g*.wav", "a_b_c_d_e_f_g_.wav"),
        ("CON.flac", "_CON.flac"),
        ("nul", "_nul"),
        ("  .hidden.  ", "hidden"),
        ("", "upload"),
        (None, "upload"),
        ("...", "upload"),
        ("x" * 300 + ".flac", "x" * 115 + ".flac"),  # 120 characters in total
        ("Blåbærsyltetøj – sang.flac", "Blåbærsyltetøj – sang.flac"),
    ],
)
def test_safe_filename(given: str | None, expected: str) -> None:
    assert safe_filename(given) == expected


@pytest.mark.parametrize(
    ("url", "video_id"),
    [
        ("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&t=42s", "dQw4w9WgXcQ"),
        ("http://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc", "dQw4w9WgXcQ"),
        ("https://youtu.be/dQw4w9WgXcQ?si=xyz", "dQw4w9WgXcQ"),
        ("youtu.be/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://www.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://www.youtube.com/embed/dQw4w9WgXcQ?rel=0", "dQw4w9WgXcQ"),
        ("https://www.youtube.com/live/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("  https://www.youtube.com/watch?v=a-b_c-d_e-f  ", "a-b_c-d_e-f"),
        ("https://www.youtube.com/watch?v=tooshort", None),
        ("https://www.youtube.com/playlist?list=PL1234567890", None),
        ("https://youtu.be/fail-oom", None),
        ("https://vimeo.com/12345678901", None),
        ("https://notyoutube.com/watch?v=dQw4w9WgXcQ", None),
        ("not a link", None),
        ("", None),
    ],
)
def test_extract_video_id(url: str, video_id: str | None) -> None:
    assert extract_video_id(url) == video_id


def test_normalize_url() -> None:
    assert normalize_url("  youtu.be/abc  ") == "https://youtu.be/abc"
    assert normalize_url("http://example.com/x") == "http://example.com/x"
    assert normalize_url("just words") == "just words"
