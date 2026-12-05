"""Serving files from a track directory, with HTTP ``Range`` support.

Only one range per request is honoured (what browsers and media elements send). A request
for several ranges gets the whole file, which the HTTP specification allows.
"""
from __future__ import annotations

import os
import re
from email.utils import formatdate
from pathlib import Path, PurePosixPath
from typing import AsyncIterator

import anyio
from karaoke_contracts import ErrorCode
from starlette.requests import Request
from starlette.responses import Response, StreamingResponse

from .errors import error_response, not_found
from .library import DELETED_MARKER, REQUEST_FILE, WORK_DIR

CHUNK_SIZE = 256 * 1024

CONTENT_TYPES = {
    ".flac": "audio/flac",
    ".json": "application/json",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".m4a": "audio/mp4",
}

_RANGE_RE = re.compile(r"^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$", re.IGNORECASE)

NO_SUCH_FILE = "That file does not exist for this song."


def resolve_media_path(track_dir: Path, relative: str) -> Path:
    """Map a URL path onto a file inside the track directory, or raise 404.

    Nothing outside the directory can be reached, and the pipeline's private files
    (``work/``, ``request.json``, temporary and hidden files) are not served.
    """
    if not relative or "\\" in relative or "\x00" in relative or ":" in relative:
        raise not_found(NO_SUCH_FILE)
    pure = PurePosixPath(relative)
    parts = pure.parts
    if pure.is_absolute() or not parts:
        raise not_found(NO_SUCH_FILE)
    for part in parts:
        # Hidden files, "..", and the spellings Windows would quietly map onto another
        # name (trailing dot or space, 8.3 short names such as REQUES~1.JSO).
        if part.startswith(".") or part[-1] in ". " or "~" in part:
            raise not_found(NO_SUCH_FILE)
    if parts[0].lower() == WORK_DIR or pure.name.lower() in (REQUEST_FILE, DELETED_MARKER) or pure.suffix.lower() == ".tmp":
        raise not_found(NO_SUCH_FILE)
    root = track_dir.resolve()
    target = (root / Path(*parts)).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        raise not_found(NO_SUCH_FILE)
    return target


def parse_range(header: str | None, size: int) -> tuple[int, int] | None | str:
    """``(start, end)`` inclusive for a satisfiable single range, ``None`` to send the whole
    file, or ``"unsatisfiable"``."""
    if not header:
        return None
    match = _RANGE_RE.match(header)
    if not match:  # several ranges, another unit, or nonsense: ignore the header
        return None
    first, last = match.group(1), match.group(2)
    if not first and not last:
        return None
    if not first:  # suffix: the last N bytes
        length = int(last)
        if length == 0:
            return "unsatisfiable"
        return max(0, size - length), size - 1
    start = int(first)
    if start >= size:
        return "unsatisfiable"
    end = min(int(last), size - 1) if last else size - 1
    if end < start:
        return None
    return start, end


async def _read_range(path: Path, start: int, length: int) -> AsyncIterator[bytes]:
    async with await anyio.open_file(path, "rb") as handle:
        await handle.seek(start)
        remaining = length
        while remaining > 0:
            chunk = await handle.read(min(CHUNK_SIZE, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def file_response(request: Request, path: Path) -> Response:
    stat = os.stat(path)
    size = stat.st_size
    etag = f'"{stat.st_mtime_ns:x}-{size:x}"'
    last_modified = formatdate(stat.st_mtime, usegmt=True)
    headers = {
        "accept-ranges": "bytes",
        "etag": etag,
        "last-modified": last_modified,
        "cache-control": "private, no-cache",
    }
    media_type = CONTENT_TYPES.get(path.suffix.lower(), "application/octet-stream")

    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)

    selected = parse_range(request.headers.get("range"), size)
    if_range = request.headers.get("if-range")
    if if_range is not None and if_range not in (etag, last_modified):
        selected = None  # the file changed since the client's partial copy: send all of it

    if selected == "unsatisfiable":
        return error_response(
            416,
            ErrorCode.BAD_REQUEST,
            "The requested part of the file does not exist.",
            headers={"content-range": f"bytes */{size}", "accept-ranges": "bytes"},
        )
    if isinstance(selected, tuple):
        start, end = selected
        status, length = 206, end - start + 1
        headers["content-range"] = f"bytes {start}-{end}/{size}"
    else:
        start, status, length = 0, 200, size
    headers["content-length"] = str(length)

    if request.method == "HEAD":
        return Response(status_code=status, headers=headers, media_type=media_type)
    return StreamingResponse(_read_range(path, start, length), status_code=status, headers=headers, media_type=media_type)
