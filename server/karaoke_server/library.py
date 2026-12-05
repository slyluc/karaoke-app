"""The track library. The filesystem is the source of truth: ``<data>/library/<trackId>/track.json``.

The folder is scanned at start-up and kept as an in-memory index afterwards. Every
directory is checked with the contract's ``validate_track`` before it is listed.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import time
from pathlib import Path

from karaoke_contracts import (
    TRACK_ID_PATTERN,
    Lyrics,
    LyricsSource,
    LyricsStatus,
    LyricsUpdate,
    Track,
)
from karaoke_contracts.validate import validate_track
from pydantic import ValidationError

from .youtube import extract_video_id

log = logging.getLogger("karaoke.library")

_TRACK_ID_RE = re.compile(TRACK_ID_PATTERN)
MANIFEST = "track.json"
LYRICS_BACKUP = "lyrics.original.json"
DELETED_MARKER = ".deleted"
WORK_DIR = "work"
REQUEST_FILE = "request.json"


def is_track_id(value: str) -> bool:
    return bool(_TRACK_ID_RE.match(value))


class TrackProblems(Exception):
    """A track directory (or an edit to it) breaks the contract rules."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems))
        self.problems = problems


class StaleRevision(Exception):
    def __init__(self, current: int) -> None:
        super().__init__(f"current revision is {current}")
        self.current = current


def atomic_write_text(path: Path, text: str) -> None:
    """Write next to the target, then swap it in, so readers never see half a file."""
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{time.monotonic_ns()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        for attempt in range(10):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:  # Windows: another process has the target open for a moment
                if attempt == 9:
                    raise
                time.sleep(0.05)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def remove_tree(path: Path, *, attempts: int = 8) -> bool:
    """Delete a directory, retrying while Windows still has files in it open. True when it is gone."""
    for attempt in range(attempts):
        if not path.exists():
            return True
        shutil.rmtree(path, ignore_errors=True)
        if not path.exists():
            return True
        time.sleep(0.05 * (attempt + 1))
    return not path.exists()


def humanize_problem(problem: str) -> str:
    """Turn a validator message into something a singer can act on."""
    match = re.match(r"lyrics\.lines\[(\d+)\](?:\.words\[(\d+)\])?: (.*)", problem)
    if not match:
        return problem.removeprefix("schema: ")
    where = f"Line {int(match.group(1)) + 1}"
    if match.group(2) is not None:
        where += f", word {int(match.group(2)) + 1}"
    return f"{where}: {match.group(3)}"


class Library:
    def __init__(self, library_dir: Path) -> None:
        self.dir = library_dir
        self._tracks: dict[str, Track] = {}
        self._video_ids: dict[str, str] = {}  # videoId -> trackId

    # ------------------------------------------------------------------ reading

    def track_dir(self, track_id: str) -> Path:
        return self.dir / track_id

    def get(self, track_id: str) -> Track | None:
        return self._tracks.get(track_id)

    def __contains__(self, track_id: object) -> bool:
        return track_id in self._tracks

    def all(self) -> list[Track]:
        """Newest first."""
        return sorted(self._tracks.values(), key=lambda t: (t.created_at, t.id), reverse=True)

    def lookup(self, track_id: str) -> tuple[str, str | None] | None:
        """``track_lookup`` for the hub: (title, artist), or None when there is no such track."""
        track = self._tracks.get(track_id)
        return (track.title, track.artist) if track else None

    def find_by_video_id(self, video_id: str) -> Track | None:
        track_id = self._video_ids.get(video_id)
        return self._tracks.get(track_id) if track_id else None

    # ------------------------------------------------------------------ scanning and adding

    def scan(self) -> None:
        """Rebuild the index from disk. Broken directories are skipped (and logged), not deleted."""
        self._tracks.clear()
        self._video_ids.clear()
        self.dir.mkdir(parents=True, exist_ok=True)
        for entry in sorted(self.dir.iterdir()):
            if not entry.is_dir() or not is_track_id(entry.name):
                continue
            if (entry / DELETED_MARKER).exists():  # a delete that Windows did not let us finish
                if not remove_tree(entry):
                    log.warning("could not finish deleting %s; will try again at the next start", entry.name)
                continue
            if not (entry / MANIFEST).is_file():
                continue  # a job in progress or a failed one kept for retry
            try:
                self.load_from_disk(entry.name)
            except TrackProblems as exc:
                log.warning("skipping %s: %s", entry.name, "; ".join(exc.problems[:3]))
        log.info("library: %d track(s) in %s", len(self._tracks), self.dir)

    def read_manifest(self, track_id: str) -> Track:
        """Load and validate one directory without touching the index."""
        track_dir = self.track_dir(track_id)
        try:
            doc = json.loads((track_dir / MANIFEST).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise TrackProblems([f"track.json cannot be read: {exc}"]) from None
        problems = validate_track(doc, track_dir=track_dir)
        if problems:
            raise TrackProblems(problems)
        track = Track.model_validate(doc)
        if track.id != track_id:
            raise TrackProblems([f"track.json says its id is {track.id}, but the folder is {track_id}"])
        return track

    def load_from_disk(self, track_id: str) -> Track:
        """Validate a directory and put it in the index (new or replacing the old entry)."""
        track = self.read_manifest(track_id)
        self.index(track)
        return track

    def index(self, track: Track) -> None:
        """Put an already validated track in the index (new or replacing the old entry)."""
        self._unindex(track.id)
        self._tracks[track.id] = track
        if track.source.kind == "youtube":
            video_id = track.source.video_id or extract_video_id(track.source.url or "")
            if video_id:
                self._video_ids.setdefault(video_id, track.id)

    def _unindex(self, track_id: str) -> None:
        self._tracks.pop(track_id, None)
        for video_id in [v for v, t in self._video_ids.items() if t == track_id]:
            del self._video_ids[video_id]

    # ------------------------------------------------------------------ writing

    def write(self, track: Track) -> None:
        """Replace ``track.json`` atomically and update the index."""
        atomic_write_text(self.track_dir(track.id) / MANIFEST, track.to_json_str(indent=2) + "\n")
        self.index(track)

    def backup_original_lyrics(self, track: Track) -> None:
        """Keep the first version of the lyrics, once, before anything changes them."""
        backup = self.track_dir(track.id) / LYRICS_BACKUP
        if not backup.exists():
            atomic_write_text(backup, track.lyrics.to_json_str(indent=2) + "\n")

    def original_lyrics(self, track_id: str) -> Lyrics | None:
        backup = self.track_dir(track_id) / LYRICS_BACKUP
        try:
            return Lyrics.model_validate_json(backup.read_text(encoding="utf-8"))
        except (OSError, ValidationError):
            return None

    def update_lyrics(self, track_id: str, update: LyricsUpdate) -> Track:
        """Apply a lyric edit. Raises ``KeyError``, ``StaleRevision`` or ``TrackProblems``."""
        current = self._tracks[track_id]
        if update.base_revision != current.lyrics.revision:
            raise StaleRevision(current.lyrics.revision)

        edited = current.model_copy(deep=True)
        lyrics = edited.lyrics
        lyrics.lines = [line.model_copy(deep=True) for line in update.lines]
        lyrics.offset_ms = update.offset_ms
        lyrics.revision = current.lyrics.revision + 1
        if lyrics.lines:
            # Someone has looked at these lines and saved them: they count as reviewed.
            lyrics.status = LyricsStatus.ALIGNED
            if lyrics.source is LyricsSource.NONE:
                lyrics.source = LyricsSource.PROVIDED
        else:
            lyrics.status, lyrics.source = LyricsStatus.NONE, LyricsSource.NONE

        problems = validate_track(edited, track_dir=self.track_dir(track_id))
        if problems:
            raise TrackProblems(problems)
        self.backup_original_lyrics(current)
        self.write(edited)
        return edited

    def forget(self, track_id: str) -> None:
        """Drop a track from the index (its files stay)."""
        self._unindex(track_id)

    def delete_files(self, track_id: str) -> bool:
        """Delete a track's directory. Returns False when some files are still locked by
        Windows; they are then removed at the next start. Safe to run in a worker thread."""
        track_dir = self.track_dir(track_id)
        if not track_dir.exists():
            return True
        try:
            (track_dir / DELETED_MARKER).write_text("", encoding="utf-8")
        except OSError:
            log.debug("could not write the delete marker in %s", track_dir, exc_info=True)
        return remove_tree(track_dir)
