from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import date, datetime, timezone
from decimal import Decimal
from enum import Enum
from pathlib import Path
from typing import Any, Iterator

from pydantic import BaseModel

from app.models import AuditEvent, JobRecord, JobStatus

_UNSET = object()

_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (
        status IN ('AUTO_APPROVED', 'HEALED_APPROVED', 'DLQ_UNRESOLVABLE')
    ),
    attempts INTEGER NOT NULL CHECK (attempts >= 0),
    idempotency_hash TEXT NOT NULL,
    raw_ocr TEXT,
    draft_json TEXT,
    final_json TEXT,
    verification_errors TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
    event_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(job_id),
    event_type TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt >= 0),
    details TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_audit_events_job_created
    ON audit_events(job_id, created_at);

CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'audit events are immutable');
END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
    SELECT RAISE(ABORT, 'audit events are immutable');
END;
"""


def _json_default(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, Enum):
        return value.value
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _encode_json(value: Any) -> str:
    return json.dumps(
        value,
        default=_json_default,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    )


def _decode_json(value: str | None) -> Any:
    return None if value is None else json.loads(value)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class Database:
    """Small synchronous SQLite store suitable for the single-process MVP."""

    def __init__(self, path: str | Path = "data/jobs.sqlite3") -> None:
        path_text = str(path)
        if path_text != ":memory:":
            Path(path_text).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._connection = sqlite3.connect(
            path_text,
            check_same_thread=False,
            isolation_level=None,
        )
        self._connection.row_factory = sqlite3.Row
        self._connection.execute("PRAGMA foreign_keys = ON")
        self._connection.execute("PRAGMA busy_timeout = 5000")
        if path_text != ":memory:":
            self._connection.execute("PRAGMA journal_mode = WAL")
        self._connection.executescript(_SCHEMA)

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                yield self._connection
            except Exception:
                self._connection.rollback()
                raise
            else:
                self._connection.commit()

    def create_job(
        self,
        *,
        status: JobStatus,
        attempts: int,
        idempotency_hash: str,
        raw_ocr: Any | None = None,
        draft_json: Any | None = None,
        final_json: Any | None = None,
        verification_errors: list[str] | None = None,
        job_id: str | None = None,
        event_type: str = "job.created",
        details: dict[str, Any] | None = None,
    ) -> JobRecord:
        if attempts < 0:
            raise ValueError("attempts must be non-negative")
        if not idempotency_hash:
            raise ValueError("idempotency_hash must not be empty")

        job_id = job_id or str(uuid.uuid4())
        now = _now()
        errors = verification_errors or []
        with self._transaction() as connection:
            connection.execute(
                """
                INSERT INTO jobs (
                    job_id, status, attempts, idempotency_hash, raw_ocr,
                    draft_json, final_json, verification_errors, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    status.value,
                    attempts,
                    idempotency_hash,
                    None if raw_ocr is None else _encode_json(raw_ocr),
                    None if draft_json is None else _encode_json(draft_json),
                    None if final_json is None else _encode_json(final_json),
                    _encode_json(errors),
                    now,
                    now,
                ),
            )
            self._insert_event(
                connection,
                job_id=job_id,
                event_type=event_type,
                attempt=attempts,
                details=details or {},
                created_at=now,
            )
            row = connection.execute(
                "SELECT * FROM jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
        return self._job_from_row(row)

    def update_job(
        self,
        job_id: str,
        *,
        status: JobStatus | None = None,
        attempts: int | None = None,
        raw_ocr: Any = _UNSET,
        draft_json: Any = _UNSET,
        final_json: Any = _UNSET,
        verification_errors: list[str] | object = _UNSET,
        event_type: str,
        details: dict[str, Any] | None = None,
    ) -> JobRecord:
        if attempts is not None and attempts < 0:
            raise ValueError("attempts must be non-negative")

        assignments = ["updated_at = ?"]
        values: list[Any] = [_now()]
        if status is not None:
            assignments.append("status = ?")
            values.append(status.value)
        if attempts is not None:
            assignments.append("attempts = ?")
            values.append(attempts)
        for column, value in (
            ("raw_ocr", raw_ocr),
            ("draft_json", draft_json),
            ("final_json", final_json),
            ("verification_errors", verification_errors),
        ):
            if value is not _UNSET:
                assignments.append(f"{column} = ?")
                values.append(_encode_json(value))
        values.append(job_id)

        with self._transaction() as connection:
            cursor = connection.execute(
                f"UPDATE jobs SET {', '.join(assignments)} WHERE job_id = ?",
                values,
            )
            if cursor.rowcount == 0:
                raise KeyError(f"job not found: {job_id}")
            row = connection.execute(
                "SELECT * FROM jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
            self._insert_event(
                connection,
                job_id=job_id,
                event_type=event_type,
                attempt=row["attempts"],
                details=details or {},
                created_at=_now(),
            )
        return self._job_from_row(row)

    def get_job(self, job_id: str) -> JobRecord | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
        return None if row is None else self._job_from_row(row)

    def list_audit_events(self, job_id: str) -> list[AuditEvent]:
        with self._lock:
            rows = self._connection.execute(
                """
                SELECT * FROM audit_events
                WHERE job_id = ?
                ORDER BY created_at, rowid
                """,
                (job_id,),
            ).fetchall()
        return [
            AuditEvent(
                event_id=row["event_id"],
                job_id=row["job_id"],
                event_type=row["event_type"],
                attempt=row["attempt"],
                details=_decode_json(row["details"]),
                created_at=row["created_at"],
            )
            for row in rows
        ]

    def close(self) -> None:
        with self._lock:
            self._connection.close()

    @staticmethod
    def _insert_event(
        connection: sqlite3.Connection,
        *,
        job_id: str,
        event_type: str,
        attempt: int,
        details: dict[str, Any],
        created_at: str,
    ) -> None:
        connection.execute(
            """
            INSERT INTO audit_events (
                event_id, job_id, event_type, attempt, details, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                str(uuid.uuid4()),
                job_id,
                event_type,
                attempt,
                _encode_json(details),
                created_at,
            ),
        )

    @staticmethod
    def _job_from_row(row: sqlite3.Row) -> JobRecord:
        return JobRecord(
            job_id=row["job_id"],
            status=row["status"],
            attempts=row["attempts"],
            idempotency_hash=row["idempotency_hash"],
            raw_ocr=_decode_json(row["raw_ocr"]),
            draft_json=_decode_json(row["draft_json"]),
            final_json=_decode_json(row["final_json"]),
            verification_errors=_decode_json(row["verification_errors"]),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
