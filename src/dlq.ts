import { z } from "zod";
import { Database } from "./db.js";
import { MAX_HEALING_RETRIES } from "./schemas/invoice.js";

export const DLQWebhookPayloadSchema = z
  .object({
    event: z.literal("document.dlq"),
    job_id: z.string().uuid(),
    status: z.literal("DLQ_UNRESOLVABLE"),
    attempts: z.number().int().min(0).max(MAX_HEALING_RETRIES),
    verification_errors: z.array(z.string()),
    idempotency_hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    created_at: z.string().datetime(),
  })
  .strict();

export type DLQWebhookPayload = z.infer<typeof DLQWebhookPayloadSchema>;
export type WebhookSender = (
  payload: DLQWebhookPayload,
) => void | Promise<void>;

export class WebhookDeliveryError extends Error {
  constructor(
    readonly jobId: string,
    options?: ErrorOptions,
  ) {
    super("DLQ webhook delivery failed", options);
  }
}

export class DLQRouter {
  constructor(
    private readonly database: Database,
    private readonly webhookSender?: WebhookSender,
  ) {}

  async route(
    jobId: string,
    verificationErrors: string[],
    attempts?: number,
  ): Promise<DLQWebhookPayload> {
    const job = this.database.getJob(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }
    const resolvedAttempts = attempts ?? job.attempts;
    validateAttempts(resolvedAttempts);

    const payload = DLQWebhookPayloadSchema.parse({
      event: "document.dlq",
      job_id: job.job_id,
      status: "DLQ_UNRESOLVABLE",
      attempts: resolvedAttempts,
      verification_errors: verificationErrors,
      idempotency_hash: job.idempotency_hash,
      created_at: new Date().toISOString(),
    });

    this.database.updateJob(
      job.job_id,
      {
        status: "DLQ_UNRESOLVABLE",
        attempts: resolvedAttempts,
        verificationErrors,
      },
      "dlq.routed",
      payload,
    );

    if (this.webhookSender) {
      try {
        await this.webhookSender(payload);
      } catch (error) {
        this.database.appendAuditEvent(
          job.job_id,
          "dlq.webhook.failed",
          resolvedAttempts,
          { delivery: "failed" },
        );
        throw new WebhookDeliveryError(job.job_id, { cause: error });
      }
    }
    return payload;
  }
}

function validateAttempts(attempts: number): void {
  if (
    !Number.isInteger(attempts) ||
    attempts < 0 ||
    attempts > MAX_HEALING_RETRIES
  ) {
    throw new RangeError(
      `attempts must be an integer between 0 and ${MAX_HEALING_RETRIES}`,
    );
  }
}

export function createFetchWebhookSender(
  url: string,
  timeoutMs: number,
): WebhookSender {
  return async (payload) => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WebhookDeliveryError(payload.job_id, { cause: error });
    }
    if (!response.ok) {
      throw new Error(`Webhook endpoint returned HTTP ${response.status}`);
    }
  };
}
