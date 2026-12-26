from __future__ import annotations

import hashlib
import json
from decimal import Decimal, InvalidOperation
from typing import Any

from pydantic import ValidationError

from app.models import Invoice, VerificationResult

_CONFIDENCE_FIELDS = (
    "vendor",
    "invoice_number",
    "date",
    "currency",
    "line_items",
    "subtotal",
    "tax",
    "total",
)


class InvoiceVerifier:
    def __init__(self, tolerance: Decimal = Decimal("0.01")) -> None:
        if not tolerance.is_finite() or tolerance < 0:
            raise ValueError("tolerance must be a finite, non-negative Decimal")
        self.tolerance = tolerance

    def verify(
        self,
        payload: Invoice | dict[str, Any],
        *,
        ocr_confidence: dict[str, float] | None = None,
    ) -> VerificationResult:
        confidence = self._base_confidence(ocr_confidence)
        try:
            invoice = payload if isinstance(payload, Invoice) else Invoice.model_validate(payload)
        except ValidationError as exc:
            errors = [
                f"schema:{'.'.join(str(part) for part in error['loc'])}: {error['msg']}"
                for error in exc.errors()
            ]
            for error in exc.errors():
                location = str(error["loc"][0]) if error["loc"] else ""
                if location in confidence:
                    confidence[location] = 0.0
            return VerificationResult(
                valid=False,
                errors=errors,
                field_confidence=confidence,
                idempotency_hash=self._hash_from_untrusted(payload),
            )

        errors: list[str] = []
        line_sum = sum((item.amount for item in invoice.line_items), Decimal("0"))
        if abs(line_sum - invoice.subtotal) > self.tolerance:
            errors.append(
                f"math:line_items_sum ({line_sum}) does not match subtotal ({invoice.subtotal}) "
                f"within tolerance ({self.tolerance})"
            )
            for field in ("line_items", "subtotal"):
                confidence[field] *= 0.5

        calculated_total = invoice.subtotal + invoice.tax
        if abs(calculated_total - invoice.total) > self.tolerance:
            errors.append(
                f"math:subtotal_plus_tax ({calculated_total}) does not match total "
                f"({invoice.total}) within tolerance ({self.tolerance})"
            )
            for field in ("subtotal", "tax", "total"):
                confidence[field] *= 0.5

        return VerificationResult(
            valid=not errors,
            errors=errors,
            field_confidence=confidence,
            idempotency_hash=self.idempotency_hash(invoice),
        )

    @staticmethod
    def idempotency_hash(invoice: Invoice) -> str:
        normalized = [
            " ".join(invoice.vendor.split()).casefold(),
            " ".join(invoice.invoice_number.split()).casefold(),
            InvoiceVerifier._canonical_decimal(invoice.total),
        ]
        encoded = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

    @classmethod
    def _base_confidence(
        cls, ocr_confidence: dict[str, float] | None
    ) -> dict[str, float]:
        result: dict[str, float] = {}
        for field in _CONFIDENCE_FIELDS:
            score = 1.0 if ocr_confidence is None else ocr_confidence.get(field, 1.0)
            if not 0.0 <= score <= 1.0:
                raise ValueError(f"OCR confidence for {field!r} must be between 0 and 1")
            result[field] = float(score)
        return result

    @staticmethod
    def _hash_from_untrusted(payload: Any) -> str | None:
        if not isinstance(payload, dict):
            return None
        vendor = payload.get("vendor")
        invoice_number = payload.get("invoice_number")
        total = payload.get("total")
        if not all(
            isinstance(value, (str, int, float, Decimal))
            for value in (vendor, invoice_number, total)
        ):
            return None
        try:
            normalized_total = Decimal(str(total))
            if not normalized_total.is_finite():
                return None
        except (InvalidOperation, ValueError):
            return None
        normalized = [
            " ".join(str(vendor).split()).casefold(),
            " ".join(str(invoice_number).split()).casefold(),
            InvoiceVerifier._canonical_decimal(normalized_total),
        ]
        encoded = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

    @staticmethod
    def _canonical_decimal(value: Decimal) -> str:
        text = format(value, "f")
        if "." in text:
            text = text.rstrip("0").rstrip(".")
        return "0" if text in ("", "-0") else text
