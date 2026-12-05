"""SQLite storage for jobs, the song queue and settings.

Tracks are *not* stored here: the library folder is the source of truth for them.
All calls are short and synchronous; one connection is shared behind a lock.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from karaoke_contracts import Job, Settings
from karaoke_contracts.ws import QueueItem
from pydantic import ValidationError

log = logging.getLogger("karaoke.db")

SCHEMA_VERSION = 1

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    id        TEXT NOT NULL UNIQUE,
    status    TEXT NOT NULL,
    job_json  TEXT NOT NULL,
    meta_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status);
CREATE TABLE IF NOT EXISTS queue_items (
    position  INTEGER PRIMARY KEY,
    queue_id  TEXT NOT NULL,
    item_json TEXT NOT NULL
);
"""


@dataclass
class JobRecord:
    """A contract ``Job`` plus what the server needs to run it (never sent to clients)."""

    job: Job
    kind: Literal["create", "realign"]
    target_track_id: str  # the track directory this job writes to
    video_id: str | None = None
    upload_id: str | None = None
    upload_path: str | None = None
    only_stages: list[str] | None = None
    retry_of: str | None = None
    seq: int = 0
    extra: dict[str, Any] = field(default_factory=dict)

    def meta(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "targetTrackId": self.target_track_id,
            "videoId": self.video_id,
            "uploadId": self.upload_id,
            "uploadPath": self.upload_path,
            "onlyStages": self.only_stages,
            "retryOf": self.retry_of,
            "extra": self.extra,
        }

    @classmethod
    def from_row(cls, seq: int, job_json: str, meta_json: str) -> "JobRecord":
        meta = json.loads(meta_json)
        return cls(
            job=Job.model_validate_json(job_json),
            kind=meta["kind"],
            target_track_id=meta["targetTrackId"],
            video_id=meta.get("videoId"),
            upload_id=meta.get("uploadId"),
            upload_path=meta.get("uploadPath"),
            only_stages=meta.get("onlyStages"),
            retry_of=meta.get("retryOf"),
            seq=seq,
            extra=meta.get("extra") or {},
        )


class Database:
    def __init__(self, path: Path) -> None:
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.executescript(_SCHEMA)
        self._conn.execute(
            "INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)", (str(SCHEMA_VERSION),)
        )

    def close(self) -> None:
        with self._lock:
            try:
                self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                log.debug("checkpoint failed", exc_info=True)
            self._conn.close()

    # ------------------------------------------------------------------ settings

    def load_settings(self) -> Settings:
        with self._lock:
            row = self._conn.execute("SELECT value FROM settings WHERE key = 'settings'").fetchone()
        if row is None:
            return Settings()
        try:
            return Settings.model_validate_json(row[0])
        except ValidationError:
            log.warning("stored settings are not valid any more; using the defaults")
            return Settings()

    def save_settings(self, settings: Settings) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT INTO settings (key, value) VALUES ('settings', ?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                (settings.to_json_str(),),
            )

    # ------------------------------------------------------------------ queue

    def load_queue(self) -> list[QueueItem]:
        with self._lock:
            rows = self._conn.execute("SELECT item_json FROM queue_items ORDER BY position").fetchall()
        items = []
        for (item_json,) in rows:
            try:
                items.append(QueueItem.model_validate_json(item_json))
            except ValidationError:
                log.warning("dropping a stored queue item that is not valid any more")
        return items

    def save_queue(self, items: list[QueueItem]) -> None:
        with self._lock:
            self._conn.execute("BEGIN")
            try:
                self._conn.execute("DELETE FROM queue_items")
                self._conn.executemany(
                    "INSERT INTO queue_items (position, queue_id, item_json) VALUES (?, ?, ?)",
                    [(index, item.queue_id, item.to_json_str()) for index, item in enumerate(items)],
                )
                self._conn.execute("COMMIT")
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise

    # ------------------------------------------------------------------ jobs

    def insert_job(self, record: JobRecord) -> None:
        with self._lock:
            cursor = self._conn.execute(
                "INSERT INTO jobs (id, status, job_json, meta_json) VALUES (?, ?, ?, ?)",
                (record.job.id, record.job.status.value, record.job.to_json_str(), json.dumps(record.meta())),
            )
            record.seq = int(cursor.lastrowid or 0)

    def update_job(self, record: JobRecord) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE jobs SET status = ?, job_json = ?, meta_json = ? WHERE id = ?",
                (record.job.status.value, record.job.to_json_str(), json.dumps(record.meta()), record.job.id),
            )

    def load_jobs(self) -> list[JobRecord]:
        with self._lock:
            rows = self._conn.execute("SELECT seq, job_json, meta_json FROM jobs ORDER BY seq").fetchall()
        records = []
        for seq, job_json, meta_json in rows:
            try:
                records.append(JobRecord.from_row(seq, job_json, meta_json))
            except (ValidationError, KeyError, json.JSONDecodeError):
                log.warning("dropping stored job #%s: it is not valid any more", seq)
        return records

    def delete_jobs(self, job_ids: list[str]) -> None:
        if not job_ids:
            return
        with self._lock:
            self._conn.executemany("DELETE FROM jobs WHERE id = ?", [(job_id,) for job_id in job_ids])
