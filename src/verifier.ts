import { createHash } from "node:crypto";
import { Decimal } from "decimal.js";
import {
  FieldConfidenceSchema,
  InvoiceFieldSchema,
  InvoiceSchema,
  MoneySchema,
  VerificationResultSchema,
  type FieldConfidence,
  type Invoice,
  type InvoiceField,
  type VerificationResult,
} from "./schemas/invoice.js";

const invoiceFields = InvoiceFieldSchema.options;
const invoiceFieldSet = new Set<string>(invoiceFields);

export class InvoiceVerifier {
  private readonly tolerance: Decimal;

  constructor(tolerance = "0.01") {
    this.tolerance = new Decimal(tolerance);
    if (!this.tolerance.isFinite() || this.tolerance.isNegative()) {
      throw new RangeError("tolerance must be a finite, non-negative decimal");
    }
  }

  verify(
    payload: unknown,
    ocrConfidence: FieldConfidence = {},
  ): VerificationResult {
    const parsedConfidence = FieldConfidenceSchema.parse(ocrConfidence);
    const confidence = Object.fromEntries(
      invoiceFields.map((field) => [field, parsedConfidence[field] ?? 1]),
    ) as Record<InvoiceField, number>;

    const parsedInvoice = InvoiceSchema.safeParse(payload);
    if (!parsedInvoice.success) {
      const errors = parsedInvoice.error.issues.map((issue) => {
        const path = issue.path.map(String).join(".");
        const field = issue.path[0];
        if (typeof field === "string" && invoiceFieldSet.has(field)) {
          confidence[field as InvoiceField] = 0;
        } else if (issue.path.length === 0) {
          for (const invoiceField of invoiceFields) {
            confidence[invoiceField] = 0;
          }
        }
        return `schema:${path || "invoice"}: ${issue.message}`;
      });

      return VerificationResultSchema.parse({
        valid: false,
        errors,
        field_confidence: confidence,
        idempotency_hash: hashFromUnvalidatedPayload(payload),
      });
    }

    const invoice = parsedInvoice.data;
    const errors: string[] = [];
    const lineItemsTotal = invoice.line_items.reduce(
      (sum, lineItem) => sum.plus(lineItem.amount),
      new Decimal(0),
    );
    const subtotal = new Decimal(invoice.subtotal);
    const tax = new Decimal(invoice.tax);
    const total = new Decimal(invoice.total);

    if (lineItemsTotal.minus(subtotal).abs().greaterThan(this.tolerance)) {
      errors.push(
        `math:line_items_sum (${lineItemsTotal.toFixed()}) does not match subtotal (${subtotal.toFixed()}) within tolerance (${this.tolerance.toFixed()})`,
      );
      confidence.line_items *= 0.5;
      confidence.subtotal *= 0.5;
    }

    const lineItemsPlusTax = lineItemsTotal.plus(tax);
    if (lineItemsPlusTax.minus(total).abs().greaterThan(this.tolerance)) {
      errors.push(
        `math:line_items_sum_plus_tax (${lineItemsPlusTax.toFixed()}) does not match total (${total.toFixed()}) within tolerance (${this.tolerance.toFixed()})`,
      );
      confidence.line_items *= 0.5;
      confidence.tax *= 0.5;
      confidence.total *= 0.5;
    }

    return VerificationResultSchema.parse({
      valid: errors.length === 0,
      errors,
      field_confidence: confidence,
      idempotency_hash: this.idempotencyHash(invoice),
    });
  }

  idempotencyHash(invoice: Invoice): string {
    const key = [
      normalizeIdentifier(invoice.vendor),
      normalizeIdentifier(invoice.invoice_number),
      canonicalDecimal(invoice.total),
    ];
    return createHash("sha256").update(JSON.stringify(key)).digest("hex");
  }
}

function normalizeIdentifier(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function canonicalDecimal(value: string): string {
  const decimal = new Decimal(value);
  if (decimal.isZero()) {
    return "0";
  }
  const fixed = decimal.toFixed();
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

function hashFromUnvalidatedPayload(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const vendor = record.vendor;
  const invoiceNumber = record.invoice_number;
  const total = MoneySchema.safeParse(record.total);
  if (
    typeof vendor !== "string" ||
    vendor.trim().length === 0 ||
    typeof invoiceNumber !== "string" ||
    invoiceNumber.trim().length === 0 ||
    !total.success
  ) {
    return null;
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        normalizeIdentifier(vendor),
        normalizeIdentifier(invoiceNumber),
        canonicalDecimal(total.data),
      ]),
    )
    .digest("hex");
}
