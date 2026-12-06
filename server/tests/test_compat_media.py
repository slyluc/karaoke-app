"""Converted (MP3) copies of FLAC stems for browsers that cannot decode FLAC, such as smart TVs."""
from __future__ import annotations

import os
import shutil
from typing import Callable

import pytest
from karaoke_contracts.paths import DEMO_TRACK_ID

from .conftest import Harness

LEAD = f"/media/{DEMO_TRACK_ID}/stems/lead.flac"

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not on PATH")


@pytest.fixture()
def lib(make_server: Callable[..., Harness]) -> Harness:
    server = make_server()
    server.install_track(DEMO_TRACK_ID)
    return server.start()


def is_mp3(data: bytes) -> bool:
    return data[:3] == b"ID3" or (data[0] == 0xFF and data[1] & 0xE0 == 0xE0)


def test_mp3_copy_is_made_once_and_cached(lib: Harness) -> None:
    response = lib.local.get(LEAD, params={"format": "mp3"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "audio/mpeg"
    assert is_mp3(response.content)
    cached = lib.config.library_dir / DEMO_TRACK_ID / "stems" / "compat" / "lead.mp3"
    assert cached.read_bytes() == response.content

    before = cached.stat().st_mtime_ns
    again = lib.local.get(LEAD, params={"format": "mp3"})
    assert again.content == response.content and cached.stat().st_mtime_ns == before

    # Ranges work on the converted copy too.
    part = lib.local.get(LEAD, params={"format": "mp3"}, headers={"range": "bytes=0-99"})
    assert part.status_code == 206 and part.content == response.content[:100]


def test_mono_copy_is_separate(lib: Harness) -> None:
    stereo = lib.local.get(LEAD, params={"format": "mp3"})
    mono = lib.local.get(LEAD, params={"format": "mp3", "channels": "1"})
    assert mono.status_code == 200 and is_mp3(mono.content) and mono.content != stereo.content
    assert (lib.config.library_dir / DEMO_TRACK_ID / "stems" / "compat" / "lead.mono.mp3").exists()


def test_stale_copy_is_made_again(lib: Harness) -> None:
    lib.local.get(LEAD, params={"format": "mp3"})
    flac = lib.config.library_dir / DEMO_TRACK_ID / "stems" / "lead.flac"
    cached = flac.parent / "compat" / "lead.mp3"
    old = cached.stat().st_mtime_ns
    os.utime(cached, ns=(old - 10**10, old - 10**10))
    lib.local.get(LEAD, params={"format": "mp3"})
    assert cached.stat().st_mtime_ns >= flac.stat().st_mtime_ns


def test_bad_conversion_requests(lib: Harness) -> None:
    assert lib.local.get(LEAD, params={"format": "wma"}).status_code == 400
    assert lib.local.get(LEAD, params={"format": "mp3", "channels": "6"}).status_code == 400
    assert lib.local.get(LEAD, params={"format": "mp3", "channels": "x"}).status_code == 400
    assert lib.local.get(f"/media/{DEMO_TRACK_ID}/pitch.json", params={"format": "mp3"}).status_code == 400
    assert lib.local.get(f"/media/{DEMO_TRACK_ID}/stems/../../x.flac", params={"format": "mp3"}).status_code == 404
