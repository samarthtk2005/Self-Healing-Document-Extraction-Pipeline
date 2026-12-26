import sqlite3
from decimal import Decimal

import pytest

from app.db import Database
from app.models import JobStatus


@pytest.fixture
def database():
    db = Database(":memory:")
    yield db
    db.close()


def test_create_and_update_job_persist_json_and_audit(database):
    job = database.create_job(
        status=JobStatus.AUTO_APPROVED,
        attempts=0,
        idempotency_hash="abc123",
        raw_ocr={"text": "invoice"},
        draft_json={"total": Decimal("12.50")},
        final_json={"total": "12.50"},
    )

    updated = database.update_job(
        job.job_id,
        status=JobStatus.HEALED_APPROVED,
        attempts=1,
        event_type="job.healed",
        details={"reason": "retry"},
    )
    events = database.list_audit_events(job.job_id)

    assert updated.status is JobStatus.HEALED_APPROVED
    assert updated.attempts == 1
    assert updated.draft_json == {"total": "12.50"}
    assert [event.event_type for event in events] == ["job.created", "job.healed"]


@pytest.mark.parametrize(
    "statement",
    [
        "UPDATE audit_events SET event_type = 'tampered' WHERE event_id = ?",
        "DELETE FROM audit_events WHERE event_id = ?",
    ],
)
def test_audit_events_cannot_be_updated_or_deleted(database, statement):
    job = database.create_job(
        status=JobStatus.AUTO_APPROVED,
        attempts=0,
        idempotency_hash="abc123",
    )
    event_id = database.list_audit_events(job.job_id)[0].event_id

    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        with database._transaction() as connection:
            connection.execute(statement, (event_id,))
