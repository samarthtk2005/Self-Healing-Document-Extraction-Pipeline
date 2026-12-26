import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from "express";
import multer from "multer";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import type { AppConfig } from "./config.js";
import type { ApplicationServices } from "./factory.js";
import {
  InvalidDocumentError,
  UpstreamServiceUnavailableError,
} from "./errors.js";
import { WebhookDeliveryError } from "./dlq.js";

const rasterMimeTypes = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/webp",
]);

const publicDirectory = fileURLToPath(new URL("../public/", import.meta.url));

export function createApp(
  config: AppConfig,
  services: ApplicationServices,
): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestLogger);
  app.use(express.static(publicDirectory));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.MAX_UPLOAD_BYTES, files: 1 },
    fileFilter: (_request, file, callback) => {
      const isImage = rasterMimeTypes.has(file.mimetype);
      const isOfflineFixture =
        config.LLM_PROVIDER === "mock" &&
        file.mimetype === "application/json";
      if (config.LLM_PROVIDER === "mock" && isImage) {
        callback(
          new UnsupportedMediaTypeError(
            "Screenshot uploads require OCR_ENGINE=tesseract and LLM_PROVIDER=gemini; mock mode accepts JSON fixtures only",
          ),
        );
        return;
      }
      if (
        (config.LLM_PROVIDER === "mock" && isOfflineFixture) ||
        (config.LLM_PROVIDER !== "mock" && isImage)
      ) {
        callback(null, true);
      } else {
        callback(new UnsupportedMediaTypeError());
      }
    },
  });

  app.get("/health", (_request, response) => {
    response.json({ status: "ok" });
  });

  app.post("/jobs", upload.single("file"), async (request, response) => {
    if (!request.file) {
      response.status(400).json({ error: "multipart file field 'file' is required" });
      return;
    }
    try {
      const job = await services.jobService.processDocument(request.file.buffer);
      response.status(201).json({
        job,
        audit_events: services.database.listAuditEvents(job.job_id),
      });
    } catch (error) {
      if (error instanceof InvalidDocumentError) {
        response.status(400).json({ error: error.message });
        return;
      }
      if (error instanceof WebhookDeliveryError) {
        response.status(502).json({
          error: "DLQ webhook delivery failed",
          job_id: error.jobId,
          status: "DLQ_UNRESOLVABLE",
        });
        return;
      }
      throw error;
    }
  });

  app.get("/jobs/:id", (request, response) => {
    const job = services.database.getJob(request.params.id!);
    if (!job) {
      response.status(404).json({ error: "job not found" });
      return;
    }
    response.json({
      job,
      audit_events: services.database.listAuditEvents(job.job_id),
    });
  });

  app.get("/metrics", (_request, response) => {
    response.json(services.database.getMetrics());
  });

  app.use(errorHandler);
  return app;
}

class UnsupportedMediaTypeError extends Error {
  constructor(
    message = "Only supported raster images or JSON mock fixtures are accepted",
  ) {
    super(message);
  }
}

const requestLogger = (
  request: Request,
  response: Response,
  next: () => void,
): void => {
  const started = performance.now();
  response.on("finish", () => {
    logger.info("http.request", {
      method: request.method,
      path: request.path,
      status: response.statusCode,
      duration_ms: Math.max(0, Math.round(performance.now() - started)),
    });
  });
  next();
};

const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    response.status(413).json({ error: "uploaded file exceeds the configured size limit" });
    return;
  }
  if (error instanceof UnsupportedMediaTypeError) {
    response.status(415).json({ error: error.message });
    return;
  }
  logger.error("request.failed", {
    error: error instanceof Error ? error.message : "unknown error",
  });
  if (error instanceof UpstreamServiceUnavailableError) {
    response.status(503).json({ error: error.message });
    return;
  }
  response.status(500).json({ error: "request processing failed" });
};
