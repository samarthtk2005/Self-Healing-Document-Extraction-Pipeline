from decimal import Decimal

from app.models import Invoice
from app.verifier import InvoiceVerifier


def invoice_data() -> dict:
    return {
        "vendor": "Acme",
        "invoice_number": "INV-1",
        "date": "2026-12-21",
        "currency": "USD",
        "line_items": [{"description": "Widget", "amount": "10.00"}],
        "subtotal": "10.00",
        "tax": "0.80",
        "total": "10.80",
    }


def test_valid_invoice_passes_math_and_calculates_stable_hash():
    verifier = InvoiceVerifier()

    result = verifier.verify(invoice_data(), ocr_confidence={"total": 0.91})
    equivalent = verifier.verify(
        {
            **invoice_data(),
            "vendor": " ACME ",
            "invoice_number": " inv-1 ",
            "total": "10.800",
        }
    )

    assert result.valid
    assert result.errors == []
    assert result.field_confidence["total"] == 0.91
    assert result.idempotency_hash == equivalent.idempotency_hash


def test_math_failure_is_reported_and_reduces_related_confidence():
    result = InvoiceVerifier(tolerance=Decimal("0.01")).verify(
        {**invoice_data(), "total": "12.00"}
    )

    assert not result.valid
    assert any("subtotal_plus_tax" in error for error in result.errors)
    assert result.field_confidence["total"] == 0.5


def test_schema_failure_is_returned_without_raising():
    result = InvoiceVerifier().verify({"vendor": "", "total": "not-money"})

    assert not result.valid
    assert any(error.startswith("schema:") for error in result.errors)
    assert result.field_confidence["vendor"] == 0.0
    assert result.idempotency_hash is None


def test_invoice_instance_is_accepted():
    invoice = Invoice.model_validate(invoice_data())

    assert InvoiceVerifier().verify(invoice).valid
