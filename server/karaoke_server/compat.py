"""Lossy copies of FLAC stems for browsers that cannot decode FLAC (many smart-TV browsers).

``GET /media/{id}/{stem}.flac?format=mp3`` (optionally ``&channels=1``) serves an MP3 made
from the stem with ffmpeg the first time it is asked for, then from a cache inside the track
directory (``compat/``). A cached copy older than its FLAC is made again.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
from pathlib import Path

from karaoke_contracts import ErrorCode

from .errors import ApiException

COMPAT_DIR = "compat"
FORMATS = {"mp3"}
BITRATE = {2: "192k", 1: "128k"}
FFMPEG_TIMEOUT_SEC = 300

_locks: dict[Path, asyncio.Lock] = {}


def compat_path(source: Path, fmt: str, channels: int) -> Path:
    suffix = "" if channels == 2 else ".mono"
    return source.parent / COMPAT_DIR / f"{source.stem}{suffix}.{fmt}"


def _fresh(target: Path, source: Path) -> bool:
    try:
        return target.stat().st_mtime_ns >= source.stat().st_mtime_ns
    except FileNotFoundError:
        return False


def _encode(source: Path, target: Path, channels: int) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise ApiException(500, ErrorCode.INTERNAL, "ffmpeg is needed to convert the audio for this screen, but it was not found.")
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part.tmp")
    command = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
        "-vn", "-ac", str(channels), "-ar", "44100",
        "-codec:a", "libmp3lame", "-b:a", BITRATE[channels], "-f", "mp3", str(partial),
    ]
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        result = subprocess.run(command, capture_output=True, timeout=FFMPEG_TIMEOUT_SEC, creationflags=flags)
    except subprocess.TimeoutExpired:
        partial.unlink(missing_ok=True)
        raise ApiException(500, ErrorCode.INTERNAL, "Converting the audio for this screen took too long.")
    if result.returncode != 0 or not partial.exists():
        partial.unlink(missing_ok=True)
        raise ApiException(500, ErrorCode.INTERNAL, "The audio could not be converted for this screen.")
    os.replace(partial, target)


async def ensure_compat(source: Path, fmt: str, channels: int) -> Path:
    """The path of an up-to-date lossy copy of ``source``, made now if needed."""
    if fmt not in FORMATS:
        raise ApiException(400, ErrorCode.BAD_REQUEST, "Unknown audio format.")
    if channels not in BITRATE:
        raise ApiException(400, ErrorCode.BAD_REQUEST, "channels must be 1 or 2.")
    if source.suffix.lower() != ".flac":
        raise ApiException(400, ErrorCode.BAD_REQUEST, "Only FLAC stems can be converted.")
    target = compat_path(source, fmt, channels)
    if _fresh(target, source):
        return target
    lock = _locks.setdefault(target, asyncio.Lock())
    async with lock:
        if not _fresh(target, source):
            await asyncio.to_thread(_encode, source, target, channels)
    return target
