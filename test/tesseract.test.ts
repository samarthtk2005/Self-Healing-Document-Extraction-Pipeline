import { describe, expect, it } from "vitest";
import { TesseractInvoiceExtractor } from "../src/extractors/tesseract.js";
import type {
  OcrEngine,
  OcrPage,
  StructuredInvoiceProvider,
} from "../src/extractors/types.js";
import {
  FieldBoxesSchema,
  FieldConfidenceSchema,
} from "../src/schemas/invoice.js";

const invoice = {
  vendor: "Acme Office Supply",
  invoice_number: "AOS-1001",
  date: "2026-12-01",
  currency: "USD",
  line_items: [{ description: "Paper Ream", amount: "25.00" }],
  subtotal: "25.00",
  tax: "2.00",
  total: "27.00",
};

describe("TesseractInvoiceExtractor", () => {
  it("maps multi-word OCR terms to normalized crop boxes and combines confidence", async () => {
    const page: OcrPage = {
      text: "Acme Office Supply",
      width: 100,
      height: 100,
      confidence: 0.8,
      words: [
        {
          text: "Acme",
          confidence: 80,
          bbox: { x0: 10, y0: 20, x1: 30, y1: 30 },
        },
        {
          text: "Office",
          confidence: 80,
          bbox: { x0: 32, y0: 20, x1: 55, y1: 30 },
        },
        {
          text: "Supply",
          confidence: 80,
          bbox: { x0: 57, y0: 20, x1: 80, y1: 30 },
        },
      ],
    };
    const ocr: OcrEngine = {
      recognize: async () => page,
      close: async () => undefined,
    };
    const provider: StructuredInvoiceProvider = {
      extract: async () => ({
        invoice,
        fieldConfidence: FieldConfidenceSchema.parse({ vendor: 0.6 }),
        tokenUsage: { inputTokens: 10, outputTokens: 5 },
        errors: [],
      }),
    };
    const extractor = new TesseractInvoiceExtractor(ocr, provider);

    const result = await extractor.extract(Buffer.from("image"), {
      attempt: 0,
      feedback: [],
      fields: [],
      crops: {},
    });

    const vendorBox = result.fieldBoxes.vendor;
    expect(vendorBox).toBeDefined();
    expect(vendorBox?.left).toBeCloseTo(0.092, 6);
    expect(vendorBox?.top).toBeCloseTo(0.192, 6);
    expect(vendorBox?.width).toBeCloseTo(0.716, 6);
    expect(vendorBox?.height).toBeCloseTo(0.116, 6);
    expect(result.fieldConfidence.vendor).toBe(0.7);
    expect(result.fieldBoxes).toEqual(FieldBoxesSchema.parse(result.fieldBoxes));
  });
});
