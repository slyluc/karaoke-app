"""Recognising YouTube links, for de-duplication."""
from __future__ import annotations

import re
from urllib.parse import parse_qs, urlsplit

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_YOUTUBE_HOSTS = ("youtube.com", "youtube-nocookie.com")
_PATH_PREFIXES = ("shorts", "embed", "live", "v", "e")
_BARE_DOMAIN_RE = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$", re.IGNORECASE)


def normalize_url(url: str) -> str:
    """Trim a pasted link and add ``https://`` when only the scheme is missing."""
    url = url.strip()
    if "://" not in url and _BARE_DOMAIN_RE.match(url):
        url = "https://" + url
    return url


def is_web_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return parts.scheme in ("http", "https") and bool(parts.hostname)


def extract_video_id(url: str) -> str | None:
    """The 11-character video id from the usual YouTube URL forms, or None.

    Handles ``youtube.com/watch?v=``, ``youtu.be/``, ``/shorts/``, ``/embed/``, ``/live/``,
    ``/v/``, the ``m.`` and ``music.`` hosts and ``youtube-nocookie.com``.
    """
    try:
        parts = urlsplit(normalize_url(url))
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    segments = [segment for segment in parts.path.split("/") if segment]
    candidate: str | None = None
    if host == "youtu.be":
        candidate = segments[0] if segments else None
    elif any(host == h or host.endswith("." + h) for h in _YOUTUBE_HOSTS):
        if segments and segments[0] == "watch" or not segments:
            values = parse_qs(parts.query).get("v")
            candidate = values[0] if values else None
        elif len(segments) >= 2 and segments[0] in _PATH_PREFIXES:
            candidate = segments[1]
    return candidate if candidate and _VIDEO_ID_RE.match(candidate) else None
