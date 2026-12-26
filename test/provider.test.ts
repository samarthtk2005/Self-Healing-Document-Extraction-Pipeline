import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GeminiProvider,
  OpenAICompatibleProvider,
} from "../src/extractors/provider.js";

const invoice = {
  vendor: "Acme",
  invoice_number: "INV-42",
  date: "2026-12-21",
  currency: "USD",
  line_items: [{ description: "Widget", amount: "10.00" }],
  subtotal: "10.00",
  tax: "0.80",
  total: "10.80",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hosted structured extraction providers", () => {
  it("uses OpenAI-compatible chat completions and reports token usage", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  invoice,
                  field_confidence: { total: 0.9 },
                }),
              },
            },
          ],
          usage: { prompt_tokens: 321, completion_tokens: 98 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider({
      apiKey: "test-secret",
      baseUrl: "https://api.example.test/v1",
      model: "test-model",
      timeoutMs: 2000,
    });

    const result = await provider.extract({
      ocrText: "invoice text",
      cropOcr: {},
      feedback: [],
      fields: [],
    });

    expect(result.invoice).toEqual(invoice);
    expect(result.fieldConfidence.total).toBe(0.9);
    expect(result.tokenUsage).toEqual({ inputTokens: 321, outputTokens: 98 });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://api.example.test/v1/chat/completions",
    );
  });

  it("uses Gemini generateContent and turns malformed JSON into a verifiable error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "not json" }] } }],
          usageMetadata: {
            promptTokenCount: 20,
            candidatesTokenCount: 5,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GeminiProvider({
      apiKey: "test-secret",
      model: "gemini-test",
      timeoutMs: 2000,
    });

    const result = await provider.extract({
      ocrText: "invoice text",
      cropOcr: {},
      feedback: ["total mismatch"],
      fields: ["total"],
    });

    expect(result.invoice).toEqual({});
    expect(result.errors).toEqual(["llm:response_not_valid_json"]);
    expect(result.tokenUsage).toEqual({ inputTokens: 20, outputTokens: 5 });
  });

  it("retries Gemini 503 responses and succeeds when the service recovers", async () => {
    const success = new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    invoice,
                    field_confidence: { total: 0.95 },
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(success);
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GeminiProvider({
      apiKey: "test-secret",
      model: "gemini-test",
      timeoutMs: 2000,
    });

    const result = await provider.extract({
      ocrText: "invoice text",
      cropOcr: {},
      feedback: [],
      fields: [],
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.invoice).toEqual(invoice);
  });

  it("surfaces a friendly service-unavailable error after bounded Gemini retries", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GeminiProvider({
      apiKey: "test-secret",
      model: "gemini-test",
      timeoutMs: 2000,
    });

    await expect(
      provider.extract({
        ocrText: "invoice text",
        cropOcr: {},
        feedback: [],
        fields: [],
      }),
    ).rejects.toThrow("HTTP 503 after 3 attempts");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("surfaces non-success provider status without exposing response bodies", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("sensitive provider error body", { status: 401 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider({
      apiKey: "test-secret",
      baseUrl: "https://api.example.test/v1",
      model: "test-model",
      timeoutMs: 2000,
    });

    await expect(
      provider.extract({
        ocrText: "",
        cropOcr: {},
        feedback: [],
        fields: [],
      }),
    ).rejects.toThrow("HTTP 401");
  });

  it("maps OpenAI-compatible 503 responses to bounded service-unavailable errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OpenAICompatibleProvider({
      apiKey: "test-secret",
      baseUrl: "https://api.example.test/v1",
      model: "test-model",
      timeoutMs: 2000,
    });

    await expect(
      provider.extract({
        ocrText: "",
        cropOcr: {},
        feedback: [],
        fields: [],
      }),
    ).rejects.toThrow("HTTP 503 after 3 attempts");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("maps hosted provider timeouts to service-unavailable errors", async () => {
    const timeoutError = new Error("request timed out");
    timeoutError.name = "TimeoutError";
    const fetchMock = vi.fn().mockRejectedValue(timeoutError);
    vi.stubGlobal("fetch", fetchMock);
    const provider = new GeminiProvider({
      apiKey: "test-secret",
      model: "gemini-test",
      timeoutMs: 2000,
    });

    await expect(
      provider.extract({
        ocrText: "",
        cropOcr: {},
        feedback: [],
        fields: [],
      }),
    ).rejects.toThrow("timed out");
  });
});
