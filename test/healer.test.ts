import { describe, expect, it } from "vitest";
import { Healer, normalizeNumericConfusions } from "../src/healer.js";
import { MockExtractor } from "../src/extractors/mock.js";
import { MockPreprocessor } from "../src/preprocess.js";
import { InvoiceVerifier } from "../src/verifier.js";

const correctInvoice = {
  vendor: "Acme",
  invoice_number: "INV-42",
  date: "2026-12-21",
  currency: "USD",
  line_items: [{ description: "Widget", amount: "10.00" }],
  subtotal: "10.00",
  tax: "0.80",
  total: "10.80",
};

function fixtureBuffer(steps: unknown[]): Buffer {
  return Buffer.from(JSON.stringify({ steps }));
}

function createHealer(maxRetries = 2): Healer {
  return new Healer(
    new MockExtractor(),
    new MockPreprocessor(),
    new InvoiceVerifier("0.01"),
    { maxRetries, confidenceThreshold: 0.7 },
  );
}

describe("Healer", () => {
  it("heals a math failure with one constraint-guided retry", async () => {
    const result = await createHealer().process(
      fixtureBuffer([
        {
          raw_ocr: "first extraction",
          draft: { ...correctInvoice, total: "12.00" },
        },
        { raw_ocr: "re-extracted total", draft: correctInvoice },
      ]),
    );

    expect(result.status).toBe("HEALED_APPROVED");
    expect(result.attempts).toBe(1);
    expect(result.history[0]?.errors[0]).toContain("line_items_sum_plus_tax");
    expect(result.finalJson).toEqual(correctInvoice);
  });

  it("routes unresolved data to DLQ after no more than two retries", async () => {
    const result = await createHealer().process(
      fixtureBuffer([
        { draft: { ...correctInvoice, total: "99.00" } },
        { draft: { ...correctInvoice, total: "98.00" } },
        { draft: { ...correctInvoice, total: "97.00" } },
      ]),
    );

    expect(result.status).toBe("DLQ_UNRESOLVABLE");
    expect(result.attempts).toBe(2);
    expect(result.history).toHaveLength(3);
    expect(result.finalJson).toBeNull();
  });

  it("performs only schema-justified numeric OCR swaps", () => {
    const result = normalizeNumericConfusions({
      ...correctInvoice,
      invoice_number: "INV-O1",
      line_items: [{ description: "Option", amount: "1O.00" }],
    });
    const normalized = result.draft as typeof correctInvoice;

    expect(normalized.line_items[0]?.amount).toBe("10.00");
    expect(normalized.invoice_number).toBe("INV-O1");
    expect(result.correctedFields).toEqual(["line_items.0.amount"]);
  });

  it("classifies a justified numeric OCR correction as healed", async () => {
    const result = await createHealer().process(
      fixtureBuffer([
        {
          draft: {
            ...correctInvoice,
            line_items: [{ description: "Widget", amount: "1O.00" }],
          },
        },
      ]),
    );

    expect(result.status).toBe("HEALED_APPROVED");
    expect(result.attempts).toBe(0);
    expect(result.finalJson).toEqual(correctInvoice);
  });

  it("retries low-confidence fields even when the math is valid", async () => {
    const result = await createHealer().process(
      fixtureBuffer([
        {
          draft: correctInvoice,
          field_confidence: { vendor: 0.2 },
        },
        {
          draft: correctInvoice,
          field_confidence: { vendor: 0.95 },
        },
      ]),
    );

    expect(result.status).toBe("HEALED_APPROVED");
    expect(result.attempts).toBe(1);
    expect(result.history[0]?.errors[0]).toContain("confidence:vendor");
  });
});
