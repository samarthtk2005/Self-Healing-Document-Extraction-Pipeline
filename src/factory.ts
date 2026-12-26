import { Database } from "./db.js";
import type { AppConfig } from "./config.js";
import { DLQRouter, createFetchWebhookSender } from "./dlq.js";
import { Healer } from "./healer.js";
import { DocumentJobService } from "./jobs.js";
import { ImagePreprocessor, MockPreprocessor } from "./preprocess.js";
import { InvoiceVerifier } from "./verifier.js";
import { MockExtractor } from "./extractors/mock.js";
import { GeminiProvider, OpenAICompatibleProvider } from "./extractors/provider.js";
import { TesseractInvoiceExtractor, TesseractOcrEngine } from "./extractors/tesseract.js";
import type { InvoiceExtractor } from "./extractors/types.js";

export interface ApplicationServices {
  database: Database;
  jobService: DocumentJobService;
  close(): Promise<void>;
}

export function createServices(config: AppConfig): ApplicationServices {
  const database = new Database(config.DATABASE_PATH);
  const extractor: InvoiceExtractor =
    config.LLM_PROVIDER === "mock"
      ? new MockExtractor()
      : createHostedExtractor(config);
  const preprocessor =
    config.LLM_PROVIDER === "mock"
      ? new MockPreprocessor()
      : new ImagePreprocessor();
  const verifier = new InvoiceVerifier(config.VERIFICATION_TOLERANCE);
  const healer = new Healer(extractor, preprocessor, verifier, {
    maxRetries: config.MAX_HEALING_RETRIES,
    confidenceThreshold: config.CONFIDENCE_THRESHOLD,
  });
  const webhookSender = config.DLQ_WEBHOOK_URL
    ? createFetchWebhookSender(
        config.DLQ_WEBHOOK_URL,
        config.DLQ_WEBHOOK_TIMEOUT_MS,
      )
    : undefined;
  const dlqRouter = new DLQRouter(database, webhookSender);
  const jobService = new DocumentJobService(database, healer, dlqRouter);

  return {
    database,
    jobService,
    async close() {
      await extractor.close?.();
      database.close();
    },
  };
}

function createHostedExtractor(config: AppConfig): TesseractInvoiceExtractor {
  if (!config.LLM_API_KEY || !config.LLM_MODEL) {
    throw new Error("Hosted provider API key and model must be configured");
  }
  const providerOptions = {
    apiKey: config.LLM_API_KEY,
    model: config.LLM_MODEL,
    timeoutMs: config.LLM_TIMEOUT_MS,
  };
  const provider =
    config.LLM_PROVIDER === "gemini"
      ? new GeminiProvider(providerOptions)
      : new OpenAICompatibleProvider({
          ...providerOptions,
          baseUrl: config.LLM_BASE_URL ?? "https://api.openai.com/v1",
        });
  return new TesseractInvoiceExtractor(
    new TesseractOcrEngine(config.TESSERACT_LANGUAGE),
    provider,
  );
}
