import type {
  FieldBoxes,
  FieldConfidence,
  InvoiceField,
} from "../schemas/invoice.js";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ExtractionContext {
  attempt: number;
  feedback: string[];
  fields: InvoiceField[];
  crops: Partial<Record<InvoiceField, Buffer>>;
}

export interface ExtractionResult {
  draft: unknown;
  rawOcr: string;
  fieldConfidence: FieldConfidence;
  fieldBoxes: FieldBoxes;
  tokenUsage: TokenUsage;
  errors: string[];
}

export interface InvoiceExtractor {
  extract(image: Buffer, context: ExtractionContext): Promise<ExtractionResult>;
  close?(): Promise<void>;
}

export interface StructuredInvoiceInput {
  ocrText: string;
  cropOcr: Partial<Record<InvoiceField, string>>;
  feedback: string[];
  fields: InvoiceField[];
}

export interface StructuredInvoiceResult {
  invoice: unknown;
  fieldConfidence: FieldConfidence;
  tokenUsage: TokenUsage;
  errors: string[];
}

export interface StructuredInvoiceProvider {
  extract(input: StructuredInvoiceInput): Promise<StructuredInvoiceResult>;
}

export interface OcrWord {
  text: string;
  confidence: number;
  bbox: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  };
}

export interface OcrPage {
  text: string;
  words: OcrWord[];
  width: number;
  height: number;
  confidence: number;
}

export interface OcrEngine {
  recognize(image: Buffer): Promise<OcrPage>;
  close(): Promise<void>;
}
