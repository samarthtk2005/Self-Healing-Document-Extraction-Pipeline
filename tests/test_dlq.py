import pytest

from app.db import Database
from app.dlq import DLQRouter
from app.models import JobStatus


def test_dlq_updates_job_records_audit_and_emits_webhook_payload():
    database = Database(":memory:")
    sent = []
    try:
        job = database.create_job(
            status=JobStatus.AUTO_APPROVED,
            attempts=1,
            idempotency_hash="hash-value",
        )

        payload = DLQRouter(database, webhook_sender=sent.append).route(
            job.job_id,
            verification_errors=["total does not reconcile"],
            attempts=2,
        )

        stored = database.get_job(job.job_id)
        events = database.list_audit_events(job.job_id)
        assert stored is not None
        assert stored.status is JobStatus.DLQ_UNRESOLVABLE
        assert stored.attempts == 2
        assert stored.verification_errors == ["total does not reconcile"]
        assert payload.status is JobStatus.DLQ_UNRESOLVABLE
        assert sent[0]["job_id"] == job.job_id
        assert sent[0]["verification_errors"] == ["total does not reconcile"]
        assert events[-1].event_type == "dlq.routed"
    finally:
        database.close()


def test_dlq_missing_job_raises():
    database = Database(":memory:")
    try:
        with pytest.raises(KeyError, match="missing"):
            DLQRouter(database).route("missing", verification_errors=["failed"])
    finally:
        database.close()
