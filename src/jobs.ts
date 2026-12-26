import { Database } from "./db.js";
import { DLQRouter } from "./dlq.js";
import { Healer } from "./healer.js";
import type { JobRecord } from "./schemas/invoice.js";

export class DocumentJobService {
  constructor(
    private readonly database: Database,
    private readonly healer: Healer,
    private readonly dlqRouter: DLQRouter,
  ) {}

  async processDocument(image: Buffer): Promise<JobRecord> {
    const outcome = await this.healer.process(image);
    const job = this.database.createJob(
      {
        status: outcome.status,
        attempts: outcome.attempts,
        idempotencyHash: outcome.idempotencyHash,
        processingMs: outcome.processingMs,
        rawOcr: outcome.rawOcr,
        draftJson: {
          invoice: outcome.draft,
          field_confidence: outcome.fieldConfidence,
        },
        finalJson: outcome.finalJson,
        verificationErrors: outcome.verificationErrors,
      },
      "job.completed",
      {
        processing_ms: outcome.processingMs,
        token_usage: outcome.tokenUsage,
      },
    );

    for (const attempt of outcome.history) {
      this.database.appendAuditEvent(
        job.job_id,
        "extraction.attempt",
        attempt.attempt,
        {
          errors: attempt.errors,
          field_confidence: attempt.field_confidence,
          corrected_fields: attempt.corrected_fields,
          token_usage: attempt.token_usage,
        },
      );
    }

    if (outcome.status === "DLQ_UNRESOLVABLE") {
      await this.dlqRouter.route(
        job.job_id,
        outcome.verificationErrors,
        outcome.attempts,
      );
    }

    const persisted = this.database.getJob(job.job_id);
    if (!persisted) {
      throw new Error(`Completed job could not be read: ${job.job_id}`);
    }
    return persisted;
  }
}
