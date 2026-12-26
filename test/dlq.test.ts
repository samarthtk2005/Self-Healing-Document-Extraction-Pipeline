import { describe, expect, it, vi } from "vitest";
import { Database } from "../src/db.js";
import { DLQRouter } from "../src/dlq.js";

describe("DLQRouter", () => {
  it("persists DLQ state and emits the mockable webhook payload", async () => {
    const database = new Database(":memory:");
    const sender = vi.fn();
    try {
      const job = database.createJob({
        status: "AUTO_APPROVED",
        attempts: 1,
        idempotencyHash: "b".repeat(64),
      });

      const payload = await new DLQRouter(database, sender).route(
        job.job_id,
        ["math:total mismatch"],
        2,
      );

      expect(payload.status).toBe("DLQ_UNRESOLVABLE");
      expect(sender).toHaveBeenCalledWith(payload);
      expect(database.getJob(job.job_id)).toMatchObject({
        status: "DLQ_UNRESOLVABLE",
        attempts: 2,
        verification_errors: ["math:total mismatch"],
      });
      expect(database.listAuditEvents(job.job_id).at(-1)?.event_type).toBe(
        "dlq.routed",
      );
    } finally {
      database.close();
    }
  });

  it("surfaces webhook errors after the DLQ state is durably recorded", async () => {
    const database = new Database(":memory:");
    try {
      const job = database.createJob({
        status: "AUTO_APPROVED",
        attempts: 1,
        idempotencyHash: null,
      });
      const sender = vi.fn().mockRejectedValue(new Error("webhook unavailable"));

      await expect(
        new DLQRouter(database, sender).route(job.job_id, ["unresolved"]),
      ).rejects.toMatchObject({ message: "DLQ webhook delivery failed" });
      expect(database.getJob(job.job_id)?.status).toBe("DLQ_UNRESOLVABLE");
      expect(database.listAuditEvents(job.job_id).at(-1)?.event_type).toBe(
        "dlq.webhook.failed",
      );
    } finally {
      database.close();
    }
  });

  it("fails explicitly for unknown jobs", async () => {
    const database = new Database(":memory:");
    try {
      await expect(
        new DLQRouter(database).route("missing", ["unresolved"]),
      ).rejects.toThrow("Job not found");
    } finally {
      database.close();
    }
  });
});
