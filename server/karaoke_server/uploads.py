"""Uploaded audio files: ``<data>/uploads/<uploadId>/<file name>``, one file per upload."""
from __future__ import annotations

import asyncio
import errno
import logging
import re
import shutil
import time
from pathlib import Path

from karaoke_contracts import UPLOAD_ID_PATTERN, ErrorCode, UploadResponse, new_upload_id
from starlette.datastructures import UploadFile

from .errors import ApiException, bad_request
from .library import remove_tree

log = logging.getLogger("karaoke.uploads")

_UPLOAD_ID_RE = re.compile(UPLOAD_ID_PATTERN)
_FORBIDDEN_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_RESERVED_NAMES = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
MAX_NAME_LENGTH = 120


def safe_filename(name: str | None) -> str:
    """A file name that is safe on Windows: no folders, no reserved characters or names."""
    name = (name or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = _FORBIDDEN_CHARS.sub("_", name).strip().strip(".").strip()
    if not name:
        return "upload"
    stem, dot, extension = name.rpartition(".")
    if not dot:
        stem, extension = name, ""
    if stem.lower() in _RESERVED_NAMES:
        stem = f"_{stem}"
    extension = extension[:12]
    stem = stem[: MAX_NAME_LENGTH - len(extension) - 1].rstrip(" .") or "upload"
    return f"{stem}.{extension}" if extension else stem


class UploadStore:
    def __init__(self, uploads_dir: Path, *, max_bytes: int) -> None:
        self.dir = uploads_dir
        self.max_bytes = max_bytes

    def too_large(self) -> ApiException:
        limit_mb = self.max_bytes // (1024 * 1024)
        return bad_request(f"That file is too large. The limit is {limit_mb} MB.", maxBytes=self.max_bytes)

    async def save(self, upload: UploadFile) -> UploadResponse:
        if upload.size is not None and upload.size > self.max_bytes:
            raise self.too_large()
        upload_id = new_upload_id()
        filename = safe_filename(upload.filename)
        folder = self.dir / upload_id
        target = folder / filename

        def copy() -> int:
            folder.mkdir(parents=True, exist_ok=False)
            upload.file.seek(0)
            with open(target, "wb") as out:
                shutil.copyfileobj(upload.file, out, length=1024 * 1024)
                return out.tell()

        try:
            size = await asyncio.to_thread(copy)
        except OSError as exc:
            await asyncio.to_thread(remove_tree, folder)
            if exc.errno == errno.ENOSPC:
                raise ApiException(
                    500, ErrorCode.DISK_FULL, "The karaoke computer's disk is full. Delete some songs and try again."
                ) from None
            log.exception("saving an upload failed")
            raise ApiException(500, ErrorCode.INTERNAL, "The file could not be saved. Please try again.") from None

        if size == 0 or size > self.max_bytes:
            await asyncio.to_thread(remove_tree, folder)
            raise bad_request("That file is empty. Choose an audio file and try again.") if size == 0 else self.too_large()
        log.info("upload %s: %s (%d bytes)", upload_id, filename, size)
        return UploadResponse(upload_id=upload_id, filename=filename, size_bytes=size)

    def path_of(self, upload_id: str) -> Path | None:
        """The stored file of an upload, or None when there is no such upload."""
        if not _UPLOAD_ID_RE.match(upload_id):
            return None
        folder = self.dir / upload_id
        if not folder.is_dir():
            return None
        files = [entry for entry in folder.iterdir() if entry.is_file()]
        return files[0] if files else None

    def remove(self, upload_id: str) -> None:
        if _UPLOAD_ID_RE.match(upload_id):
            remove_tree(self.dir / upload_id)

    def cleanup(self, *, older_than_sec: float, keep: set[str]) -> int:
        """Delete uploads nobody will use any more. Returns how many were removed."""
        removed = 0
        if not self.dir.is_dir():
            return 0
        cutoff = time.time() - older_than_sec
        for folder in self.dir.iterdir():
            if not folder.is_dir() or folder.name in keep:
                continue
            try:
                if folder.stat().st_mtime < cutoff and remove_tree(folder):
                    removed += 1
            except OSError:
                log.debug("could not check upload %s", folder, exc_info=True)
        return removed
