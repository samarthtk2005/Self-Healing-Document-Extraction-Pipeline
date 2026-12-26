import sharp from "sharp";
import { createWorker } from "tesseract.js";
import {
  FieldBoxesSchema,
  FieldConfidenceSchema,
  InvoiceFieldSchema,
  type FieldBoxes,
  type FieldConfidence,
  type InvoiceField,
  type NormalizedBoundingBox,
} from "../schemas/invoice.js";
import type {
  ExtractionContext,
  ExtractionResult,
  InvoiceExtractor,
  OcrEngine,
  OcrPage,
  OcrWord,
  StructuredInvoiceProvider,
} from "./types.js";

type TesseractWorker = Awaited<ReturnType<typeof createWorker>>;

export class TesseractOcrEngine implements OcrEngine {
  private workerPromise: Promise<TesseractWorker> | undefined;

  constructor(private readonly language = "eng") {}

  async recognize(image: Buffer): Promise<OcrPage> {
    const worker = await this.getWorker();
    const [result, metadata] = await Promise.all([
      worker.recognize(image),
      sharp(image).metadata(),
    ]);
    if (!metadata.width || !metadata.height) {
      throw new Error("Unable to read OCR image dimensions");
    }
    const words: OcrWord[] = (result.data.blocks ?? [])
      .flatMap((block) =>
        block.paragraphs.flatMap((paragraph) =>
          paragraph.lines.flatMap((line) => line.words),
        ),
      )
      .map((word) => ({
        text: word.text,
        confidence: word.confidence,
        bbox: {
          x0: word.bbox.x0,
          y0: word.bbox.y0,
          x1: word.bbox.x1,
          y1: word.bbox.y1,
        },
      }));
    return {
      text: result.data.text,
      words,
      width: metadata.width,
      height: metadata.height,
      confidence: result.data.confidence / 100,
    };
  }

  async close(): Promise<void> {
    if (this.workerPromise) {
      const worker = await this.workerPromise;
      await worker.terminate();
      this.workerPromise = undefined;
    }
  }

  private getWorker(): Promise<TesseractWorker> {
    this.workerPromise ??= createWorker(this.language);
    return this.workerPromise;
  }
}

export class TesseractInvoiceExtractor implements InvoiceExtractor {
  constructor(
    private readonly ocr: OcrEngine,
    private readonly provider: StructuredInvoiceProvider,
  ) {}

  async extract(
    image: Buffer,
    context: ExtractionContext,
  ): Promise<ExtractionResult> {
    const page = await this.ocr.recognize(image);
    const cropOcr: Partial<Record<InvoiceField, string>> = {};
    for (const [field, crop] of Object.entries(context.crops)) {
      if (crop) {
        cropOcr[field as InvoiceField] = (await this.ocr.recognize(crop)).text;
      }
    }
    const structured = await this.provider.extract({
      ocrText: page.text,
      cropOcr,
      feedback: context.feedback,
      fields: context.fields,
    });
    const inferredBoxes = inferFieldBoxes(structured.invoice, page);
    const confidence = combineConfidence(
      page.confidence,
      structured.fieldConfidence,
    );
    return {
      draft: structured.invoice,
      rawOcr: page.text,
      fieldConfidence: confidence,
      fieldBoxes: FieldBoxesSchema.parse(inferredBoxes),
      tokenUsage: structured.tokenUsage,
      errors: structured.errors,
    };
  }

  async close(): Promise<void> {
    await this.ocr.close();
  }
}

function combineConfidence(
  ocrConfidence: number,
  modelConfidence: FieldConfidence,
): FieldConfidence {
  const confidence: Record<InvoiceField, number> = {
    vendor: 0,
    invoice_number: 0,
    date: 0,
    currency: 0,
    line_items: 0,
    subtotal: 0,
    tax: 0,
    total: 0,
  };
  for (const field of InvoiceFieldSchema.options) {
    const modelScore = modelConfidence[field];
    confidence[field] =
      modelScore === undefined
        ? ocrConfidence
        : (ocrConfidence + modelScore) / 2;
  }
  return FieldConfidenceSchema.parse(confidence);
}

function inferFieldBoxes(
  invoice: unknown,
  page: OcrPage,
): FieldBoxes {
  if (!isRecord(invoice)) {
    return FieldBoxesSchema.parse({});
  }
  const lineItems = Array.isArray(invoice.line_items)
    ? invoice.line_items
        .filter(isRecord)
        .map((lineItem) => lineItem.description)
        .filter((description): description is string => typeof description === "string")
    : [];
  const terms: Partial<Record<InvoiceField, string[]>> = {
    vendor: typeof invoice.vendor === "string" ? [invoice.vendor] : [],
    invoice_number:
      typeof invoice.invoice_number === "string" ? [invoice.invoice_number] : [],
    date: typeof invoice.date === "string" ? [invoice.date] : [],
    currency: typeof invoice.currency === "string" ? [invoice.currency] : [],
    subtotal: typeof invoice.subtotal === "string" ? [invoice.subtotal] : [],
    tax: typeof invoice.tax === "string" ? [invoice.tax] : [],
    total: typeof invoice.total === "string" ? [invoice.total] : [],
    line_items: lineItems,
  };
  const boxes: Partial<Record<InvoiceField, NormalizedBoundingBox>> = {};

  for (const [field, candidates] of Object.entries(terms)) {
    const matchedWords: OcrWord[] = [];
    for (const candidate of candidates ?? []) {
      matchedWords.push(...findTermWords(candidate, page.words));
    }
    if (matchedWords.length > 0) {
      boxes[field as InvoiceField] = normalizedBox(matchedWords, page);
    }
  }
  return FieldBoxesSchema.parse(boxes);
}

function findTermWords(candidate: string, words: OcrWord[]): OcrWord[] {
  const target = candidate
    .split(/\s+/)
    .map(normalizeToken)
    .filter((token) => token.length > 0);
  if (target.length === 0) {
    return [];
  }
  for (let start = 0; start <= words.length - target.length; start += 1) {
    const matched = words.slice(start, start + target.length);
    if (
      matched.every(
        (word, index) => normalizeToken(word.text) === target[index],
      )
    ) {
      return matched;
    }
  }
  return [];
}

function normalizedBox(words: OcrWord[], page: OcrPage): NormalizedBoundingBox {
  const x0 = Math.min(...words.map((word) => word.bbox.x0));
  const y0 = Math.min(...words.map((word) => word.bbox.y0));
  const x1 = Math.max(...words.map((word) => word.bbox.x1));
  const y1 = Math.max(...words.map((word) => word.bbox.y1));
  const padding = 0.008;
  const left = Math.max(0, x0 / page.width - padding);
  const top = Math.max(0, y0 / page.height - padding);
  const right = Math.min(1, x1 / page.width + padding);
  const bottom = Math.min(1, y1 / page.height + padding);
  const width = Math.min(1 - left, Math.max(0.001, right - left));
  const height = Math.min(1 - top, Math.max(0.001, bottom - top));
  return {
    left,
    top,
    width,
    height,
  };
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
