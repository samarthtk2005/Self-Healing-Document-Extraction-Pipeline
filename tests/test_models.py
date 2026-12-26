from datetime import date
from decimal import Decimal

import pytest
from pydantic import ValidationError

from app.models import Invoice, JobStatus


def valid_invoice_data() -> dict:
    return {
        "vendor": " Acme ",
        "invoice_number": " INV-1 ",
        "date": "2026-12-21",
        "currency": "USD",
        "line_items": [{"description": "Widget", "quantity": "2", "unit_price": "5", "amount": "10"}],
        "subtotal": "10",
        "tax": "0.80",
        "total": "10.80",
    }


def test_invoice_normalizes_identifiers_and_parses_exact_iso_date():
    invoice = Invoice.model_validate(valid_invoice_data())

    assert invoice.vendor == "Acme"
    assert invoice.invoice_number == "INV-1"
    assert invoice.date == date(2026, 12, 21)
    assert invoice.line_items[0].amount == Decimal("10")


@pytest.mark.parametrize("date_value", ["21-12-2026", "2026-2-1", "2026-12-21T00:00:00"])
def test_invoice_rejects_non_iso_date_values(date_value):
    data = valid_invoice_data()
    data["date"] = date_value

    with pytest.raises(ValidationError):
        Invoice.model_validate(data)


def test_job_status_has_only_terminal_outcomes():
    assert {status.value for status in JobStatus} == {
        "AUTO_APPROVED",
        "HEALED_APPROVED",
        "DLQ_UNRESOLVABLE",
    }
