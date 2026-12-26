import { describe, expect, it } from "vitest";
import { InvoiceVerifier } from "../src/verifier.js";

const invoice = {
  vendor: " Acme ",
  invoice_number: "INV-42",
  date: "2026-12-21",
  currency: "USD",
  line_items: [{ description: "Widget", amount: "10.00" }],
  subtotal: "10.00",
  tax: "0.80",
  total: "10.80",
};

describe("InvoiceVerifier", () => {
  it("approves correct math and produces a normalized stable hash", () => {
    const verifier = new InvoiceVerifier();
    const first = verifier.verify(invoice, { total: 0.91 });
    const second = verifier.verify({
      ...invoice,
      vendor: "ACME",
      total: "10.800",
    });

    expect(first.valid).toBe(true);
    expect(first.errors).toEqual([]);
    expect(first.field_confidence.total).toBe(0.91);
    expect(first.idempotency_hash).toBe(second.idempotency_hash);
    expect(first.idempotency_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("catches subtotal and total discrepancies and lowers related confidence", () => {
    const result = new InvoiceVerifier("0.01").verify(
      { ...invoice, subtotal: "9.00", total: "12.00" },
      { total: 0.8 },
    );

    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.field_confidence.line_items).toBe(0.25);
    expect(result.field_confidence.subtotal).toBe(0.5);
    expect(result.field_confidence.total).toBe(0.4);
  });

  it("returns schema failures instead of treating malformed input as an invoice", () => {
    const result = new InvoiceVerifier().verify({
      ...invoice,
      date: "2026-02-30",
      total: "",
    });

    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.startsWith("schema:date"))).toBe(
      true,
    );
    expect(result.field_confidence.date).toBe(0);
    expect(result.idempotency_hash).toBeNull();
  });

  it("still hashes valid idempotency fields when a different invoice field is invalid", () => {
    const result = new InvoiceVerifier().verify({
      ...invoice,
      date: "2026-02-30",
    });

    expect(result.valid).toBe(false);
    expect(result.idempotency_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects invalid tolerance and confidence values", () => {
    expect(() => new InvoiceVerifier("-0.01")).toThrow(RangeError);
    expect(() => new InvoiceVerifier().verify(invoice, { total: 1.1 })).toThrow();
  });
});
