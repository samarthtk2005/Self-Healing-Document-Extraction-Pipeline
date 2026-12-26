import { performance } from "node:perf_hooks";
import {
  FieldConfidenceSchema,
  InvoiceFieldSchema,
  InvoiceSchema,
  MoneySchema,
  VerificationResultSchema,
  type FieldConfidence,
  type FieldBoxes,
  type InvoiceField,
  type JobStatus,
  type VerificationResult,
} from "./schemas/invoice.js";
import { InvoiceVerifier } from "./verifier.js";
import type {
  ExtractionContext,
  ExtractionResult,
  InvoiceExtractor,
  TokenUsage,
} from "./extractors/types.js";
import type {
  DocumentPreprocessor,
  PreparedImage,
} from "./preprocess.js";

export interface HealerOptions {
  maxRetries?: number;
  confidenceThreshold?: number;
}

export interface AttemptSummary {
  attempt: number;
  errors: string[];
  field_confidence: FieldConfidence;
  corrected_fields: string[];
  token_usage: TokenUsage;
}

export interface HealingOutcome {
  status: JobStatus;
  attempts: number;
  idempotencyHash: string | null;
  rawOcr: Array<{ attempt: number; text: string }>;
  draft: unknown;
  fieldConfidence: FieldConfidence;
  finalJson: unknown | null;
  verificationErrors: string[];
  tokenUsage: TokenUsage;
  processingMs: number;
  history: AttemptSummary[];
}

const invoiceFields = InvoiceFieldSchema.options;
const invoiceFieldSet = new Set<string>(invoiceFields);

export class Healer {
  private readonly maxRetries: number;
  private readonly confidenceThreshold: number;

  constructor(
    private readonly extractor: InvoiceExtractor,
    private readonly preprocessor: DocumentPreprocessor,
    private readonly verifier: InvoiceVerifier,
    options: HealerOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 2;
    this.confidenceThreshold = options.confidenceThreshold ?? 0.7;
    if (
      !Number.isInteger(this.maxRetries) ||
      this.maxRetries < 0 ||
      this.maxRetries > 2
    ) {
      throw new RangeError("maxRetries must be an integer between 0 and 2");
    }
    if (
      !Number.isFinite(this.confidenceThreshold) ||
      this.confidenceThreshold < 0 ||
      this.confidenceThreshold > 1
    ) {
      throw new RangeError("confidenceThreshold must be between 0 and 1");
    }
  }

  async process(input: Buffer): Promise<HealingOutcome> {
    const started = performance.now();
    const prepared: PreparedImage = await this.preprocessor.preprocess(input);
    const rawOcr: Array<{ attempt: number; text: string }> = [];
    const history: AttemptSummary[] = [];
    const totalTokenUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let attempt = 0;
    let feedback: string[] = [];
    let fields: InvoiceField[] = [];
    let crops: Partial<Record<InvoiceField, Buffer>> = {};
    let latestExtraction: ExtractionResult | undefined;
    let latestDraft: unknown;
    let latestVerification: VerificationResult | undefined;
    let latestErrors: string[] = [];

    while (true) {
      const context: ExtractionContext = { attempt, feedback, fields, crops };
      const extracted = await this.extractor.extract(prepared.buffer, context);
      const normalized = normalizeNumericConfusions(extracted.draft);
      const fieldConfidence = confidenceAfterCorrections(
        extracted.fieldConfidence,
        normalized.correctedFields,
      );
      const verification = this.verifier.verify(
        normalized.draft,
        fieldConfidence,
      );
      const lowConfidenceFields = invoiceFields.filter(
        (field) =>
          verification.field_confidence[field] < this.confidenceThreshold,
      );
      const errors = [...verification.errors, ...extracted.errors];
      for (const field of lowConfidenceFields) {
        errors.push(
          `confidence:${field}: ${verification.field_confidence[field].toFixed(3)} is below threshold ${this.confidenceThreshold.toFixed(3)}`,
        );
      }

      rawOcr.push({ attempt, text: extracted.rawOcr });
      history.push({
        attempt,
        errors,
        field_confidence: verification.field_confidence,
        corrected_fields: normalized.correctedFields,
        token_usage: extracted.tokenUsage,
      });
      totalTokenUsage.inputTokens += extracted.tokenUsage.inputTokens;
      totalTokenUsage.outputTokens += extracted.tokenUsage.outputTokens;
      latestExtraction = extracted;
      latestDraft = normalized.draft;
      latestVerification = verification;
      latestErrors = errors;

      if (errors.length === 0 || attempt >= this.maxRetries) {
        break;
      }

      fields = fieldsToRetry(errors, lowConfidenceFields);
      feedback = errors;
      crops = await this.createRetryCrops(
        prepared.buffer,
        fields,
        extracted.fieldBoxes,
      );
      attempt += 1;
    }

    if (!latestExtraction || !latestVerification) {
      throw new Error("Extraction loop produced no result");
    }

    const approved =
      latestErrors.length === 0 &&
      latestVerification.valid &&
      allConfident(
        latestVerification.field_confidence,
        this.confidenceThreshold,
      );
      const wasCorrected = history.some(
        (entry) => entry.corrected_fields.length > 0,
      );
    const status: JobStatus = !approved
      ? "DLQ_UNRESOLVABLE"
      : attempt === 0
          ? wasCorrected
            ? "HEALED_APPROVED"
            : "AUTO_APPROVED"
          : "HEALED_APPROVED";

    return {
      status,
      attempts: attempt,
      idempotencyHash: latestVerification.idempotency_hash,
      rawOcr,
      draft: latestDraft,
      fieldConfidence: latestVerification.field_confidence,
      finalJson: approved ? InvoiceSchema.parse(latestDraft) : null,
      verificationErrors: approved ? [] : latestErrors,
      tokenUsage: totalTokenUsage,
      processingMs: Math.max(
        0,
        Number((performance.now() - started).toFixed(3)),
      ),
      history,
    };
  }

  private async createRetryCrops(
    image: Buffer,
    fields: InvoiceField[],
    boxes: FieldBoxes,
  ): Promise<Partial<Record<InvoiceField, Buffer>>> {
    const crops: Partial<Record<InvoiceField, Buffer>> = {};
    let fullPageCrop: Buffer | undefined;
    for (const field of fields) {
      const box = boxes[field];
      if (box) {
        crops[field] = await this.preprocessor.cropForRetry(image, box);
      } else {
        fullPageCrop ??= await this.preprocessor.cropForRetry(image);
        crops[field] = fullPageCrop;
      }
    }
    return crops;
  }
}

export function normalizeNumericConfusions(draft: unknown): {
  draft: unknown;
  correctedFields: string[];
} {
  if (!isRecord(draft)) {
    return { draft, correctedFields: [] };
  }
  const normalized: Record<string, unknown> = { ...draft };
  const correctedFields: string[] = [];
  for (const field of ["subtotal", "tax", "total"]) {
    const value = normalized[field];
    const correction = correctMoneyValue(value);
    if (correction !== undefined) {
      normalized[field] = correction;
      correctedFields.push(field);
    }
  }
  if (Array.isArray(normalized.line_items)) {
    normalized.line_items = normalized.line_items.map((item, index) => {
      if (!isRecord(item)) {
        return item;
      }
      const correction = correctMoneyValue(item.amount);
      if (correction === undefined) {
        return item;
      }
      correctedFields.push(`line_items.${index}.amount`);
      return { ...item, amount: correction };
    });
  }
  return { draft: normalized, correctedFields };
}

function correctMoneyValue(value: unknown): string | undefined {
  if (typeof value !== "string" || MoneySchema.safeParse(value).success) {
    return undefined;
  }
  const corrected = value.replace(/[Oo]/g, "0").replace(/[Il]/g, "1");
  return corrected !== value && MoneySchema.safeParse(corrected).success
    ? corrected
    : undefined;
}

function confidenceAfterCorrections(
  confidence: FieldConfidence,
  correctedFields: string[],
): FieldConfidence {
  const adjusted = { ...confidence };
  for (const corrected of correctedFields) {
    const field = corrected.split(".")[0];
    if (field && invoiceFieldSet.has(field)) {
      const key = field as InvoiceField;
      adjusted[key] = (adjusted[key] ?? 1) * 0.8;
    }
  }
  return FieldConfidenceSchema.parse(adjusted);
}

function fieldsToRetry(
  errors: string[],
  lowConfidenceFields: InvoiceField[],
): InvoiceField[] {
  const fields = new Set<InvoiceField>(lowConfidenceFields);
  for (const error of errors) {
    if (error.startsWith("math:line_items_sum_plus_tax")) {
      fields.add("line_items");
      fields.add("tax");
      fields.add("total");
    } else if (error.startsWith("math:line_items_sum")) {
      fields.add("line_items");
      fields.add("subtotal");
    } else {
      const field = error.match(/^(?:schema|confidence):([^:.]+)/)?.[1];
      if (field && invoiceFieldSet.has(field)) {
        fields.add(field as InvoiceField);
      }
    }
  }
  return fields.size === 0 ? [...invoiceFields] : [...fields];
}

function allConfident(
  confidence: FieldConfidence,
  threshold: number,
): boolean {
  return invoiceFields.every(
    (field) => (confidence[field] ?? 0) >= threshold,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
