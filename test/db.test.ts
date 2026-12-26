import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Database } from "../src/db.js";
import { JobRecordSchema } from "../src/schemas/invoice.js";

describe("Database", () => {
  it("persists JSON and writes audit events atomically", () => {
    const database = new Database(":memory:");
    try {
      const job = database.createJob({
        status: "AUTO_APPROVED",
        attempts: 0,
        idempotencyHash: "a".repeat(64),
        rawOcr: { text: "invoice" },
        draftJson: { total: "12.50" },
        finalJson: { total: "12.50" },
      });
      const updated = database.updateJob(
        job.job_id,
        { status: "HEALED_APPROVED", attempts: 1 },
        "job.healed",
        { reason: "retry succeeded" },
      );
      const events = database.listAuditEvents(job.job_id);

      expect(JobRecordSchema.parse(updated).status).toBe("HEALED_APPROVED");
      expect(updated.raw_ocr).toEqual({ text: "invoice" });
      expect(updated.draft_json).toEqual({ total: "12.50" });
      expect(events.map((event) => event.event_type)).toEqual([
        "job.created",
        "job.healed",
      ]);
    } finally {
      database.close();
    }
  });

  it.each([
    "UPDATE audit_events SET event_type = 'tampered' WHERE event_id = ?",
    "DELETE FROM audit_events WHERE event_id = ?",
  ])("rejects audit mutation: %s", (statement) => {
    const directory = mkdtempSync(join(tmpdir(), "document-extraction-test-"));
    const databasePath = join(directory, "test.sqlite");
    const database = new Database(databasePath);
    try {
      const job = database.createJob({
        status: "AUTO_APPROVED",
        attempts: 0,
        idempotencyHash: null,
      });
      const eventId = database.listAuditEvents(job.job_id)[0]?.event_id;
      if (!eventId) {
        throw new Error("Expected created audit event");
      }
      database.close();

      const directConnection = new DatabaseSync(databasePath);
      try {
        expect(() => {
          directConnection.prepare(statement).run(eventId);
        }).toThrow(/immutable/);
      } finally {
        directConnection.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rolls back a job insert if its audit write fails", () => {
    const database = new Database(":memory:");
    try {
      const existing = database.createJob({
        status: "AUTO_APPROVED",
        attempts: 0,
        idempotencyHash: null,
      });

      expect(() =>
        database.createJob({
          jobId: existing.job_id,
          status: "HEALED_APPROVED",
          attempts: 1,
          idempotencyHash: null,
        }),
      ).toThrow();
      expect(database.listAuditEvents(existing.job_id)).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("calculates status rates and latency percentiles", () => {
    const database = new Database(":memory:");
    try {
      database.createJob({
        status: "AUTO_APPROVED",
        attempts: 0,
        idempotencyHash: null,
        processingMs: 10,
      });
      database.createJob({
        status: "HEALED_APPROVED",
        attempts: 1,
        idempotencyHash: null,
        processingMs: 30,
      });
      database.createJob({
        status: "DLQ_UNRESOLVABLE",
        attempts: 2,
        idempotencyHash: null,
        processingMs: 90,
      });

      expect(database.getMetrics()).toMatchObject({
        total_jobs: 3,
        approval_rate: 2 / 3,
        auto_approval_rate: 1 / 3,
        healed_rate: 1 / 3,
        dlq_rate: 1 / 3,
        p50_latency_ms: 30,
        p95_latency_ms: 90,
      });
    } finally {
      database.close();
    }
  });
});
