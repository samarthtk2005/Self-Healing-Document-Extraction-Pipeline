import { z } from "zod";
import {
  FieldConfidenceSchema,
  type FieldConfidence,
} from "../schemas/invoice.js";
import { UpstreamServiceUnavailableError } from "../errors.js";
import type {
  StructuredInvoiceInput,
  StructuredInvoiceProvider,
  StructuredInvoiceResult,
  TokenUsage,
} from "./types.js";

export interface HostedProviderOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface OpenAICompatibleOptions extends HostedProviderOptions {
  baseUrl: string;
}

const noConfidence = FieldConfidenceSchema.parse({});
const OpenAIResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z
          .object({ content: z.string().nullable().optional() })
          .optional(),
      }),
    )
    .optional(),
  usage: z
    .object({
      prompt_tokens: z.number().int().min(0).optional(),
      completion_tokens: z.number().int().min(0).optional(),
    })
    .optional(),
});
const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional() })).optional() })
          .optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().min(0).optional(),
      candidatesTokenCount: z.number().int().min(0).optional(),
    })
    .optional(),
});
const geminiMaxAttempts = 3;
const transientProviderStatusCodes = new Set([408, 429, 500, 502, 503, 504]);

export class OpenAICompatibleProvider implements StructuredInvoiceProvider {
  constructor(private readonly options: OpenAICompatibleOptions) {}

  async extract(input: StructuredInvoiceInput): Promise<StructuredInvoiceResult> {
    const base = this.options.baseUrl.endsWith("/")
      ? this.options.baseUrl
      : `${this.options.baseUrl}/`;
    const response = await fetchOpenAICompatibleWithRetry(
      new URL("chat/completions", base),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.options.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: makePrompt(input) },
          ],
        }),
      },
      this.options.timeoutMs,
    );
    const body = OpenAIResponseSchema.parse(await response.json());
    const content = body.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("OpenAI-compatible provider returned an empty response");
    }
    return parseProviderContent(content, {
      inputTokens: body.usage?.prompt_tokens ?? 0,
      outputTokens: body.usage?.completion_tokens ?? 0,
    });
  }
}

export class GeminiProvider implements StructuredInvoiceProvider {
  constructor(private readonly options: HostedProviderOptions) {}

  async extract(input: StructuredInvoiceInput): Promise<StructuredInvoiceResult> {
    const endpoint = new URL(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.options.model)}:generateContent`,
    );
    endpoint.searchParams.set("key", this.options.apiKey);
    const response = await fetchGeminiWithRetry(
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            { parts: [{ text: `${systemPrompt}\n\n${makePrompt(input)}` }] },
          ],
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
          },
        }),
      },
      this.options.timeoutMs,
    );
    const body = GeminiResponseSchema.parse(await response.json());
    const content = body.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("");
    if (!content) {
      throw new Error("Gemini provider returned an empty response");
    }
    return parseProviderContent(content, {
      inputTokens: body.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
    });
  }
}

async function fetchGeminiWithRetry(
  endpoint: URL,
  request: Omit<RequestInit, "signal">,
  timeoutMs: number,
): Promise<Response> {
  for (let attempt = 0; attempt < geminiMaxAttempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        ...request,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (attempt === geminiMaxAttempts - 1) {
        throw new UpstreamServiceUnavailableError(
          isTimeoutError(error)
            ? "Gemini request timed out after retries. Please wait and retry."
            : "Gemini is temporarily unavailable. Please wait and retry.",
        );
      }
      await retryDelay(attempt);
      continue;
    }
    if (response.ok) {
      return response;
    }
    if (!transientProviderStatusCodes.has(response.status)) {
      throw new Error(`Gemini provider returned HTTP ${response.status}`);
    }
    if (attempt === geminiMaxAttempts - 1) {
      throw new UpstreamServiceUnavailableError(
        `Gemini is temporarily unavailable (HTTP ${response.status} after 3 attempts). Please wait and retry.`,
      );
    }
    await retryDelay(attempt);
  }
  throw new Error("Gemini retry loop ended unexpectedly");
}

const systemPrompt = [
  "Extract invoice fields from the supplied OCR text.",
  "Return only a JSON object with keys invoice and field_confidence.",
  "All money values must be decimal strings, never JSON numbers.",
  "Use YYYY-MM-DD dates, uppercase 3-letter currency codes, and extended line-item amounts.",
  "field_confidence values must be between 0 and 1.",
  "Do not guess unreadable values; preserve them as null or an invalid value for verification.",
].join(" ");

function makePrompt(input: StructuredInvoiceInput): string {
  return JSON.stringify({
    ocr_text: input.ocrText,
    retry_fields: input.fields,
    exact_verification_feedback: input.feedback,
    cropped_region_ocr: input.cropOcr,
    required_invoice_fields: [
      "vendor",
      "invoice_number",
      "date",
      "currency",
      "line_items",
      "subtotal",
      "tax",
      "total",
    ],
    line_item_fields: ["description", "amount"],
    money_encoding: "decimal strings with up to 4 fractional digits",
  });
}

function parseProviderContent(
  content: string,
  tokenUsage: TokenUsage,
): StructuredInvoiceResult {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return {
      invoice: {},
      fieldConfidence: noConfidence,
      tokenUsage,
      errors: ["llm:response_not_valid_json"],
    };
  }

  if (!isRecord(parsed)) {
    return {
      invoice: {},
      fieldConfidence: noConfidence,
      tokenUsage,
      errors: ["llm:response_not_json_object"],
    };
  }

  const envelope = parsed;
  const confidence = FieldConfidenceSchema.safeParse(envelope.field_confidence);
  return {
    invoice: "invoice" in envelope ? envelope.invoice : parsed,
    fieldConfidence: confidence.success ? confidence.data : noConfidence,
    tokenUsage,
    errors: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function fetchOpenAICompatibleWithRetry(
  endpoint: URL,
  request: Omit<RequestInit, "signal">,
  timeoutMs: number,
): Promise<Response> {
  for (let attempt = 0; attempt < geminiMaxAttempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        ...request,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (attempt === geminiMaxAttempts - 1) {
        throw new UpstreamServiceUnavailableError(
          isTimeoutError(error)
            ? "OpenAI-compatible provider request timed out after retries. Please wait and retry."
            : "OpenAI-compatible provider is temporarily unavailable. Please wait and retry.",
        );
      }
      await retryDelay(attempt);
      continue;
    }
    if (response.ok) {
      return response;
    }
    if (!transientProviderStatusCodes.has(response.status)) {
      throw new Error(`OpenAI-compatible provider returned HTTP ${response.status}`);
    }
    if (attempt === geminiMaxAttempts - 1) {
      throw new UpstreamServiceUnavailableError(
        `OpenAI-compatible provider is temporarily unavailable (HTTP ${response.status} after 3 attempts). Please wait and retry.`,
      );
    }
    await retryDelay(attempt);
  }
  throw new Error("OpenAI-compatible retry loop ended unexpectedly");
}

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      error.name === "TimeoutError")
  );
}

async function retryDelay(attempt: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
}
