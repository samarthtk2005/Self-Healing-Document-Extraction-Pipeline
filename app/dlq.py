from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Callable

from pydantic import BaseModel, ConfigDict

from app.db import Database
from app.models import JobStatus

WebhookSender = Callable[[dict[str, Any]], None]


class DLQWebhookPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event: str = "document.dlq"
    job_id: str
    status: JobStatus
    attempts: int
    verification_errors: list[str]
    idempotency_hash: str
    created_at: datetime


class DLQRouter:
    def __init__(
        self,
        database: Database,
        webhook_sender: WebhookSender | None = None,
    ) -> None:
        self.database = database
        self.webhook_sender = webhook_sender

    def route(
        self,
        job_id: str,
        *,
        verification_errors: list[str],
        attempts: int | None = None,
    ) -> DLQWebhookPayload:
        job = self.database.get_job(job_id)
        if job is None:
            raise KeyError(f"job not found: {job_id}")

        resolved_attempts = job.attempts if attempts is None else attempts
        if resolved_attempts < 0:
            raise ValueError("attempts must be non-negative")
        timestamp = datetime.now(timezone.utc)
        payload = DLQWebhookPayload(
            job_id=job.job_id,
            status=JobStatus.DLQ_UNRESOLVABLE,
            attempts=resolved_attempts,
            verification_errors=verification_errors,
            idempotency_hash=job.idempotency_hash,
            created_at=timestamp,
        )
        serialized_payload = payload.model_dump(mode="json")
        self.database.update_job(
            job_id,
            status=JobStatus.DLQ_UNRESOLVABLE,
            attempts=resolved_attempts,
            verification_errors=verification_errors,
            event_type="dlq.routed",
            details=serialized_payload,
        )
        if self.webhook_sender is not None:
            self.webhook_sender(serialized_payload)
        return payload
