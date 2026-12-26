import "dotenv/config";
import { z } from "zod";

const optionalEnvString = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().optional(),
);

const EnvironmentSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_PATH: z.string().min(1).default("data/jobs.sqlite3"),
    OCR_ENGINE: z.enum(["mock", "tesseract"]).default("mock"),
    LLM_PROVIDER: z.enum(["mock", "openai-compatible", "gemini"]).default("mock"),
    LLM_API_KEY: optionalEnvString,
    LLM_BASE_URL: optionalEnvString,
    LLM_MODEL: optionalEnvString,
    LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
    TESSERACT_LANGUAGE: z.string().min(2).default("eng"),
    VERIFICATION_TOLERANCE: z.string().regex(/^\d+(?:\.\d+)?$/).default("0.01"),
    MAX_HEALING_RETRIES: z.coerce.number().int().min(0).max(2).default(2),
    CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
    MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).max(52428800).default(10485760),
    DLQ_WEBHOOK_URL: optionalEnvString,
    DLQ_WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(5000),
  })
  .superRefine((config, context) => {
    if (config.LLM_PROVIDER !== "mock" && !config.LLM_API_KEY) {
      context.addIssue({
        code: "custom",
        path: ["LLM_API_KEY"],
        message: "is required when using a hosted LLM provider",
      });
    }
    if (config.LLM_PROVIDER !== "mock" && !config.LLM_MODEL) {
      context.addIssue({
        code: "custom",
        path: ["LLM_MODEL"],
        message: "is required when using a hosted LLM provider",
      });
    }
    if (config.LLM_PROVIDER !== "mock" && config.OCR_ENGINE !== "tesseract") {
      context.addIssue({
        code: "custom",
        path: ["OCR_ENGINE"],
        message: "must be tesseract when using a hosted LLM provider",
      });
    }
    if (config.DLQ_WEBHOOK_URL) {
      try {
        const webhookUrl = new URL(config.DLQ_WEBHOOK_URL);
        if (!["http:", "https:"].includes(webhookUrl.protocol)) {
          context.addIssue({
            code: "custom",
            path: ["DLQ_WEBHOOK_URL"],
            message: "must use HTTP or HTTPS",
          });
        }
      } catch {
        context.addIssue({
          code: "custom",
          path: ["DLQ_WEBHOOK_URL"],
          message: "must be a valid URL",
        });
      }
    }
    if (config.LLM_PROVIDER === "openai-compatible" && config.LLM_BASE_URL) {
      try {
        const providerUrl = new URL(config.LLM_BASE_URL);
        if (providerUrl.protocol !== "https:" && providerUrl.hostname !== "localhost") {
          context.addIssue({
            code: "custom",
            path: ["LLM_BASE_URL"],
            message: "must use HTTPS outside localhost to protect API credentials",
          });
        }
      } catch {
        context.addIssue({
          code: "custom",
          path: ["LLM_BASE_URL"],
          message: "must be a valid URL",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof EnvironmentSchema>;

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  return EnvironmentSchema.parse(environment);
}
