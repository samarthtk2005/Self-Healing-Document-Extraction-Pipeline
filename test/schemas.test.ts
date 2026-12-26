import { describe, expect, it } from "vitest";
import {
  ExtractionDraftSchema,
  InvoiceSchema,
  IsoDateSchema,
  MoneySchema,
} from "../src/schemas/invoice.js";

const validInvoice = {
  vendor: " Acme ",
  invoice_number: " INV-42 ",
  date: "2026-12-21",
  currency: "USD",
  line_items: [{ description: " Widget ", amount: "12.500" }],
  subtotal: "12.5",
  tax: "1.00",
  total: "13.5",
};

describe("invoice schemas", () => {
  it("normalizes identifiers and keeps money as exact decimal strings", () => {
    const parsed = InvoiceSchema.parse(validInvoice);

    expect(parsed.vendor).toBe("Acme");
    expect(parsed.invoice_number).toBe("INV-42");
    expect(parsed.line_items[0]?.amount).toBe("12.500");
  });

  it.each(["2026-02-29", "2026-13-01", "2026-2-01", "2026-01-01T00:00:00"])(
    "rejects invalid ISO dates: %s",
    (value) => {
      expect(IsoDateSchema.safeParse(value).success).toBe(false);
    },
  );

  it.each(["", "1.23456", "01.20", "NaN", "1e2"])(
    "rejects non-canonical money strings: %s",
    (value) => {
      expect(MoneySchema.safeParse(value).success).toBe(false);
    },
  );

  it("defaults confidence and rejects unknown invoice fields", () => {
    const draft = ExtractionDraftSchema.parse({ invoice: validInvoice });

    expect(draft.field_confidence).toEqual({});
    expect(
      InvoiceSchema.safeParse({ ...validInvoice, unexpected: true }).success,
    ).toBe(false);
  });
});
