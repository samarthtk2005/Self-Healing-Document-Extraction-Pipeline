import { z } from "zod";
import {
  FieldBoxesSchema,
  FieldConfidenceSchema,
} from "../schemas/invoice.js";
import { InvalidDocumentError } from "../errors.js";
import type {
  ExtractionContext,
  ExtractionResult,
  InvoiceExtractor,
  TokenUsage,
} from "./types.js";

const MockStepSchema = z
  .object({
    raw_ocr: z.string().optional(),
    draft: z.unknown(),
    field_confidence: FieldConfidenceSchema.optional(),
    field_boxes: FieldBoxesSchema.optional(),
    token_usage: z
      .object({
        inputTokens: z.number().int().min(0),
        outputTokens: z.number().int().min(0),
      })
      .strict()
      .optional(),
  })
  .strict();

const MockDocumentSchema = z
  .object({
    steps: z.array(MockStepSchema).min(1).max(3),
  })
  .strict();

const emptyConfidence = FieldConfidenceSchema.parse({});
const emptyBoxes = FieldBoxesSchema.parse({});

export class MockExtractor implements InvoiceExtractor {
  async extract(
    image: Buffer,
    context: ExtractionContext,
  ): Promise<ExtractionResult> {
    let fixture: unknown;
    try {
      fixture = JSON.parse(image.toString("utf8")) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new InvalidDocumentError(
          "Offline mock mode requires a JSON fixture file; configure Tesseract and an LLM provider for image input",
        );
      }
      throw error;
    }

    const parsedFixture = MockDocumentSchema.safeParse(fixture);
    if (!parsedFixture.success) {
      throw new InvalidDocumentError(
        "Offline mock fixture does not match the documented steps format",
      );
    }

    const step =
      parsedFixture.data.steps[
        Math.min(context.attempt, parsedFixture.data.steps.length - 1)
      ]!;
    const tokenUsage: TokenUsage = step.token_usage ?? {
      inputTokens: 300,
      outputTokens: 120,
    };
    return {
      draft: step.draft,
      rawOcr: step.raw_ocr ?? "",
      fieldConfidence: step.field_confidence ?? emptyConfidence,
      fieldBoxes: step.field_boxes ?? emptyBoxes,
      tokenUsage,
      errors: [],
    };
  }
}
