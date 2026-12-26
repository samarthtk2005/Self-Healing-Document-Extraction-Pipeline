from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator


class JobStatus(StrEnum):
    AUTO_APPROVED = "AUTO_APPROVED"
    HEALED_APPROVED = "HEALED_APPROVED"
    DLQ_UNRESOLVABLE = "DLQ_UNRESOLVABLE"


class LineItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    description: str = Field(min_length=1)
    quantity: Decimal | None = None
    unit_price: Decimal | None = None
    amount: Decimal

    @field_validator("description")
    @classmethod
    def description_must_not_be_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("description must not be blank")
        return value

    @field_validator("quantity", "unit_price", "amount")
    @classmethod
    def amounts_must_be_finite(cls, value: Decimal | None) -> Decimal | None:
        if value is not None and not value.is_finite():
            raise ValueError("amounts must be finite numbers")
        return value


class Invoice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    vendor: str = Field(min_length=1)
    invoice_number: str = Field(min_length=1)
    date: date
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    line_items: list[LineItem] = Field(min_length=1)
    subtotal: Decimal
    tax: Decimal
    total: Decimal

    @field_validator("vendor", "invoice_number")
    @classmethod
    def identifiers_must_not_be_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("value must not be blank")
        return value

    @field_validator("date", mode="before")
    @classmethod
    def require_iso_date(cls, value: Any) -> Any:
        if isinstance(value, str):
            try:
                parsed = date.fromisoformat(value)
            except ValueError as exc:
                raise ValueError("date must use YYYY-MM-DD format") from exc
            if parsed.isoformat() != value:
                raise ValueError("date must use YYYY-MM-DD format")
            return parsed
        if isinstance(value, datetime):
            raise ValueError("date must use YYYY-MM-DD format")
        return value

    @field_validator("subtotal", "tax", "total")
    @classmethod
    def totals_must_be_finite(cls, value: Decimal) -> Decimal:
        if not value.is_finite():
            raise ValueError("totals must be finite numbers")
        return value


class ExtractionDraft(BaseModel):
    model_config = ConfigDict(extra="forbid")

    invoice: Invoice
    field_confidence: dict[str, float] = Field(default_factory=dict)

    @field_validator("field_confidence")
    @classmethod
    def confidence_must_be_bounded(cls, value: dict[str, float]) -> dict[str, float]:
        for field_name, confidence in value.items():
            if not 0.0 <= confidence <= 1.0:
                raise ValueError(f"confidence for {field_name!r} must be between 0 and 1")
        return value


class VerificationResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    valid: bool
    errors: list[str]
    field_confidence: dict[str, float]
    idempotency_hash: str | None = None


class JobRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: str
    status: JobStatus
    attempts: int = Field(ge=0)
    idempotency_hash: str
    raw_ocr: Any | None = None
    draft_json: Any | None = None
    final_json: Any | None = None
    verification_errors: list[str] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class AuditEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event_id: str
    job_id: str
    event_type: str
    attempt: int = Field(ge=0)
    details: dict[str, Any]
    created_at: datetime
