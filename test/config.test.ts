import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("configuration", () => {
  it("defaults to offline mode with a bounded retry count", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      LLM_PROVIDER: "mock",
      OCR_ENGINE: "mock",
    });

    expect(config.LLM_PROVIDER).toBe("mock");
    expect(config.MAX_HEALING_RETRIES).toBe(2);
  });

  it("requires credentials and HTTPS for hosted OpenAI-compatible providers", () => {
    expect(() =>
      loadConfig({
        LLM_PROVIDER: "openai-compatible",
        OCR_ENGINE: "tesseract",
        LLM_MODEL: "test-model",
        LLM_API_KEY: "test-secret",
        LLM_BASE_URL: "http://provider.example",
      }),
    ).toThrow(/HTTPS/);
    expect(() =>
      loadConfig({
        LLM_PROVIDER: "gemini",
        OCR_ENGINE: "tesseract",
        LLM_MODEL: "test-model",
      }),
    ).toThrow(/LLM_API_KEY/);
  });
});
