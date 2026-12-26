import { z } from "zod";

export const MAX_HEALING_RETRIES = 2;

export const JobStatusSchema = z.enum([
  "AUTO_APPROVED",
  "HEALED_APPROVED",
  "DLQ_UNRESOLVABLE",
]);

export const InvoiceFieldSchema = z.enum([
  "vendor",
  "invoice_number",
  "date",
  "currency",
  "line_items",
  "subtotal",
  "tax",
  "total",
]);

export const MoneySchema = z
  .string()
  .trim()
  .regex(
    /^-?(?:0|[1-9]\d*)(?:\.\d{1,4})?$/,
    "Expected a decimal amount string with up to 4 fractional digits",
  );

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      Number.isFinite(parsed.valueOf()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "Expected a real YYYY-MM-DD date");

export const LineItemSchema = z
  .object({
    description: z.string().trim().min(1),
    amount: MoneySchema,
  })
  .strict();

export const InvoiceSchema = z
  .object({
    vendor: z.string().trim().min(1),
    invoice_number: z.string().trim().min(1),
    date: IsoDateSchema,
    currency: z.string().regex(/^[A-Z]{3}$/, "Expected a 3-letter currency code"),
    line_items: z.array(LineItemSchema).min(1),
    subtotal: MoneySchema,
    tax: MoneySchema,
    total: MoneySchema,
  })
  .strict();

export const FieldConfidenceSchema = z
  .object({
    vendor: z.number().min(0).max(1).optional(),
    invoice_number: z.number().min(0).max(1).optional(),
    date: z.number().min(0).max(1).optional(),
    currency: z.number().min(0).max(1).optional(),
    line_items: z.number().min(0).max(1).optional(),
    subtotal: z.number().min(0).max(1).optional(),
    tax: z.number().min(0).max(1).optional(),
    total: z.number().min(0).max(1).optional(),
  })
  .strict();

export const BoundingBoxSchema = z
  .object({
    left: z.number().min(0).max(1),
    top: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  })
  .strict()
  .refine((box) => box.left + box.width <= 1 && box.top + box.height <= 1);

export const FieldBoxesSchema = z
  .object({
    vendor: BoundingBoxSchema.optional(),
    invoice_number: BoundingBoxSchema.optional(),
    date: BoundingBoxSchema.optional(),
    currency: BoundingBoxSchema.optional(),
    line_items: BoundingBoxSchema.optional(),
    subtotal: BoundingBoxSchema.optional(),
    tax: BoundingBoxSchema.optional(),
    total: BoundingBoxSchema.optional(),
  })
  .strict();

export const ExtractionDraftSchema = z
  .object({
    invoice: InvoiceSchema,
    field_confidence: FieldConfidenceSchema.default({}),
  })
  .strict();

export const VerificationResultSchema = z
  .object({
    valid: z.boolean(),
    errors: z.array(z.string()),
    field_confidence: z.object({
      vendor: z.number().min(0).max(1),
      invoice_number: z.number().min(0).max(1),
      date: z.number().min(0).max(1),
      currency: z.number().min(0).max(1),
      line_items: z.number().min(0).max(1),
      subtotal: z.number().min(0).max(1),
      tax: z.number().min(0).max(1),
      total: z.number().min(0).max(1),
    }),
    idempotency_hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  })
  .strict();

export const JobRecordSchema = z
  .object({
    job_id: z.string().uuid(),
    status: JobStatusSchema,
    attempts: z.number().int().min(0).max(MAX_HEALING_RETRIES),
    idempotency_hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    processing_ms: z.number().finite().min(0),
    raw_ocr: z.unknown().nullable(),
    draft_json: z.unknown().nullable(),
    final_json: z.unknown().nullable(),
    verification_errors: z.array(z.string()),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .strict();

export const AuditEventSchema = z
  .object({
    event_id: z.string().uuid(),
    job_id: z.string().uuid(),
    event_type: z.string().min(1),
    attempt: z.number().int().min(0).max(MAX_HEALING_RETRIES),
    details: z.record(z.string(), z.unknown()),
    created_at: z.string().datetime(),
  })
  .strict();

export type JobStatus = z.infer<typeof JobStatusSchema>;
export type InvoiceField = z.infer<typeof InvoiceFieldSchema>;
export type Invoice = z.infer<typeof InvoiceSchema>;
export type ExtractionDraft = z.infer<typeof ExtractionDraftSchema>;
export type FieldConfidence = z.infer<typeof FieldConfidenceSchema>;
export type FieldBoxes = z.infer<typeof FieldBoxesSchema>;
export type NormalizedBoundingBox = z.infer<typeof BoundingBoxSchema>;
export type VerificationResult = z.infer<typeof VerificationResultSchema>;
export type JobRecord = z.infer<typeof JobRecordSchema>;
export type AuditEvent = z.infer<typeof AuditEventSchema>;
