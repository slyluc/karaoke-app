"""Opt-in lyrics lookup on LRCLIB (https://lrclib.net).

Only used when a job sets ``options.useLrclib``. The request carries the track title,
the artist name and the duration, under a generic client name: nothing personal.

    GET {base}/api/get?track_name=...&artist_name=...&duration=...

    200 -> { "id", "trackName", "artistName", "albumName", "duration",
             "instrumental", "plainLyrics", "syncedLyrics" }
    404 -> { "code": 404, "name": "TrackNotFound", "message": "..." }

``fetch`` can be replaced in tests, so nothing here needs the network to be tested.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Callable

from .lyrics_text import parse_lrc, parse_lyrics_text

DEFAULT_BASE_URL = "https://lrclib.net"
USER_AGENT = "karaoke-app/0.1"
TIMEOUT_SEC = 15.0

# (url, headers, timeout) -> (status code, body bytes)
Fetch = Callable[[str, dict[str, str], float], tuple[int, bytes]]


@dataclass
class LrclibLyrics:
    synced: list[tuple[float, str]] = field(default_factory=list)  # (start seconds, line)
    plain: list[str] = field(default_factory=list)
    instrumental: bool = False
    track_name: str | None = None
    artist_name: str | None = None
    duration: float | None = None

    @property
    def has_text(self) -> bool:
        return bool(self.synced or self.plain)


class LrclibError(Exception):
    """The lookup could not be completed (network problem, bad answer)."""


def _urllib_fetch(url: str, headers: dict[str, str], timeout: float) -> tuple[int, bytes]:
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed https host
            return int(response.status), response.read()
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.read()


def build_url(title: str, artist: str | None, duration_sec: float | None, base_url: str = DEFAULT_BASE_URL) -> str:
    query: dict[str, str] = {"track_name": title.strip()}
    if artist and artist.strip():
        query["artist_name"] = artist.strip()
    if duration_sec and duration_sec > 0:
        query["duration"] = str(int(round(duration_sec)))
    return base_url.rstrip("/") + "/api/get?" + urllib.parse.urlencode(query)


def parse_response(status: int, body: bytes) -> LrclibLyrics | None:
    """Turn an ``/api/get`` answer into lyrics; None means "not found"."""
    if status == 404:
        return None
    if status != 200:
        raise LrclibError(f"LRCLIB answered with HTTP {status}")
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LrclibError("LRCLIB sent an answer that could not be read") from exc
    if not isinstance(data, dict):
        raise LrclibError("LRCLIB sent an unexpected answer")
    duration = data.get("duration")
    return LrclibLyrics(
        synced=parse_lrc(data.get("syncedLyrics")),
        plain=parse_lyrics_text(data.get("plainLyrics")),
        instrumental=bool(data.get("instrumental")),
        track_name=data.get("trackName"),
        artist_name=data.get("artistName"),
        duration=float(duration) if isinstance(duration, (int, float)) else None,
    )


def lookup(
    title: str | None,
    artist: str | None,
    duration_sec: float | None,
    *,
    base_url: str = DEFAULT_BASE_URL,
    fetch: Fetch | None = None,
    timeout: float = TIMEOUT_SEC,
) -> LrclibLyrics | None:
    """Look a song up. Returns None when LRCLIB does not have it.

    Raises ``LrclibError`` for network trouble or a malformed answer.
    """
    if not title or not title.strip():
        return None
    url = build_url(title, artist, duration_sec, base_url)
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    try:
        status, body = (fetch or _urllib_fetch)(url, headers, timeout)
    except LrclibError:
        raise
    except Exception as exc:  # noqa: BLE001 - URLError, timeouts, DNS failures
        raise LrclibError(f"LRCLIB could not be reached: {exc}") from exc
    return parse_response(status, body)
