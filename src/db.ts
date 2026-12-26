import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";
import {
  AuditEventSchema,
  JobRecordSchema,
  JobStatusSchema,
  MAX_HEALING_RETRIES,
  type AuditEvent,
  type JobRecord,
  type JobStatus,
} from "./schemas/invoice.js";

const schema = `
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (
    status IN ('AUTO_APPROVED', 'HEALED_APPROVED', 'DLQ_UNRESOLVABLE')
  ),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND ${MAX_HEALING_RETRIES}),
  idempotency_hash TEXT,
  processing_ms REAL NOT NULL DEFAULT 0 CHECK (processing_ms >= 0),
  raw_ocr TEXT,
  draft_json TEXT,
  final_json TEXT,
  verification_errors TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(job_id),
  event_type TEXT NOT NULL CHECK (length(event_type) > 0),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 0 AND ${MAX_HEALING_RETRIES}),
  details TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_audit_events_job_created
  ON audit_events(job_id, created_at);

CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit events are immutable');
END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit events are immutable');
END;
`;

export interface CreateJobInput {
  status: JobStatus;
  attempts: number;
  idempotencyHash: string | null;
  processingMs?: number;
  rawOcr?: unknown;
  draftJson?: unknown;
  finalJson?: unknown;
  verificationErrors?: string[];
  jobId?: string;
}

export interface UpdateJobInput {
  status?: JobStatus;
  attempts?: number;
  idempotencyHash?: string | null;
  processingMs?: number;
  rawOcr?: unknown;
  draftJson?: unknown;
  finalJson?: unknown;
  verificationErrors?: string[];
}

export class Database {
  private readonly connection: DatabaseSync;

  constructor(path = process.env.DATABASE_PATH ?? "data/jobs.sqlite3") {
    const databasePath = path === ":memory:" ? path : resolve(path);
    if (databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }

    this.connection = new DatabaseSync(databasePath);
    this.connection.exec("PRAGMA foreign_keys = ON");
    this.connection.exec("PRAGMA busy_timeout = 5000");
    if (databasePath !== ":memory:") {
      this.connection.exec("PRAGMA journal_mode = WAL");
    }
    this.connection.exec(schema);
    this.ensureProcessingTimeColumn();
  }

  createJob(
    input: CreateJobInput,
    eventType = "job.created",
    details: Record<string, unknown> = {},
  ): JobRecord {
    JobStatusSchema.parse(input.status);
    validateAttempts(input.attempts);
    validateProcessingTime(input.processingMs ?? 0);
    if (input.idempotencyHash !== null && !/^[a-f0-9]{64}$/.test(input.idempotencyHash)) {
      throw new TypeError("idempotencyHash must be a lowercase SHA-256 hex digest or null");
    }
    validateEventType(eventType);

    const jobId = input.jobId ?? randomUUID();
    const now = new Date().toISOString();
    return this.transaction(() => {
      this.connection
        .prepare(
          `INSERT INTO jobs (
            job_id, status, attempts, idempotency_hash, raw_ocr, draft_json,
            final_json, processing_ms, verification_errors, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          jobId,
          input.status,
          input.attempts,
          input.idempotencyHash,
          optionalJson(input.rawOcr),
          optionalJson(input.draftJson),
          optionalJson(input.finalJson),
          input.processingMs ?? 0,
          stringifyJson(input.verificationErrors ?? []),
          now,
          now,
        );
      this.insertAuditEvent(jobId, eventType, input.attempts, details, now);
      const row = this.connection
        .prepare("SELECT * FROM jobs WHERE job_id = ?")
        .get(jobId);
      if (!row) {
        throw new Error(`Created job could not be read: ${jobId}`);
      }
      return parseJobRow(row);
    });
  }

  updateJob(
    jobId: string,
    input: UpdateJobInput,
    eventType: string,
    details: Record<string, unknown> = {},
  ): JobRecord {
    if (input.status !== undefined) {
      JobStatusSchema.parse(input.status);
    }
    if (input.attempts !== undefined) {
      validateAttempts(input.attempts);
    }
    if (input.processingMs !== undefined) {
      validateProcessingTime(input.processingMs);
    }
    if (
      input.idempotencyHash !== undefined &&
      input.idempotencyHash !== null &&
      !/^[a-f0-9]{64}$/.test(input.idempotencyHash)
    ) {
      throw new TypeError("idempotencyHash must be a lowercase SHA-256 hex digest or null");
    }
    validateEventType(eventType);

    const assignments = ["updated_at = ?"];
    const values: SQLInputValue[] = [new Date().toISOString()];
    appendUpdate(assignments, values, "status", input.status);
    appendUpdate(assignments, values, "attempts", input.attempts);
    appendUpdate(assignments, values, "idempotency_hash", input.idempotencyHash);
    appendUpdate(assignments, values, "processing_ms", input.processingMs);
    appendJsonUpdate(assignments, values, "raw_ocr", input.rawOcr);
    appendJsonUpdate(assignments, values, "draft_json", input.draftJson);
    appendJsonUpdate(assignments, values, "final_json", input.finalJson);
    if (input.verificationErrors !== undefined) {
      assignments.push("verification_errors = ?");
      values.push(stringifyJson(input.verificationErrors));
    }
    values.push(jobId);

    return this.transaction(() => {
      const result = this.connection
        .prepare(`UPDATE jobs SET ${assignments.join(", ")} WHERE job_id = ?`)
        .run(...values);
      if (Number(result.changes) === 0) {
        throw new Error(`Job not found: ${jobId}`);
      }
      const row = this.connection
        .prepare("SELECT * FROM jobs WHERE job_id = ?")
        .get(jobId);
      if (!row) {
        throw new Error(`Updated job could not be read: ${jobId}`);
      }
      const job = parseJobRow(row);
      this.insertAuditEvent(jobId, eventType, job.attempts, details, job.updated_at);
      return job;
    });
  }

  getJob(jobId: string): JobRecord | null {
    const row = this.connection
      .prepare("SELECT * FROM jobs WHERE job_id = ?")
      .get(jobId);
    return row ? parseJobRow(row) : null;
  }

  listAuditEvents(jobId: string): AuditEvent[] {
    return this.connection
      .prepare(
        `SELECT * FROM audit_events
         WHERE job_id = ?
         ORDER BY created_at, rowid`,
      )
      .all(jobId)
      .map(parseAuditRow);
  }

  appendAuditEvent(
    jobId: string,
    eventType: string,
    attempt: number,
    details: Record<string, unknown> = {},
  ): AuditEvent {
    validateAttempts(attempt);
    validateEventType(eventType);
    return this.transaction(() => {
      if (!this.getJob(jobId)) {
        throw new Error(`Job not found: ${jobId}`);
      }
      const event = {
        event_id: randomUUID(),
        job_id: jobId,
        event_type: eventType,
        attempt,
        details,
        created_at: new Date().toISOString(),
      };
      this.connection
        .prepare(
          `INSERT INTO audit_events (
            event_id, job_id, event_type, attempt, details, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.event_id,
          event.job_id,
          event.event_type,
          event.attempt,
          stringifyJson(event.details),
          event.created_at,
        );
      return AuditEventSchema.parse(event);
    });
  }

  getMetrics(): {
    total_jobs: number;
    status_counts: Record<JobStatus, number>;
    approval_rate: number;
    auto_approval_rate: number;
    healed_rate: number;
    dlq_rate: number;
    average_attempts: number;
    p50_latency_ms: number;
    p95_latency_ms: number;
  } {
    const rows = this.connection
      .prepare("SELECT status, attempts, processing_ms FROM jobs")
      .all();
    const statusCounts: Record<JobStatus, number> = {
      AUTO_APPROVED: 0,
      HEALED_APPROVED: 0,
      DLQ_UNRESOLVABLE: 0,
    };
    const latencies: number[] = [];
    let attemptsTotal = 0;
    for (const row of rows) {
      const status = JobStatusSchema.parse(row["status"]);
      statusCounts[status] += 1;
      attemptsTotal += Number(row["attempts"]);
      latencies.push(Number(row["processing_ms"]));
    }
    latencies.sort((left, right) => left - right);
    const total = rows.length;
    const approved = statusCounts.AUTO_APPROVED + statusCounts.HEALED_APPROVED;
    const percentile = (fraction: number): number =>
      latencies.length === 0
        ? 0
        : latencies[Math.max(0, Math.ceil(fraction * latencies.length) - 1)]!;

    return {
      total_jobs: total,
      status_counts: statusCounts,
      approval_rate: total === 0 ? 0 : approved / total,
      auto_approval_rate: total === 0 ? 0 : statusCounts.AUTO_APPROVED / total,
      healed_rate: total === 0 ? 0 : statusCounts.HEALED_APPROVED / total,
      dlq_rate: total === 0 ? 0 : statusCounts.DLQ_UNRESOLVABLE / total,
      average_attempts: total === 0 ? 0 : attemptsTotal / total,
      p50_latency_ms: percentile(0.5),
      p95_latency_ms: percentile(0.95),
    };
  }

  close(): void {
    this.connection.close();
  }

  private transaction<T>(operation: () => T): T {
    this.connection.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.connection.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.connection.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Database operation failed and rollback also failed",
        );
      }
      throw error;
    }
  }

  private insertAuditEvent(
    jobId: string,
    eventType: string,
    attempt: number,
    details: Record<string, unknown>,
    createdAt: string,
  ): void {
    this.connection
      .prepare(
        `INSERT INTO audit_events (
          event_id, job_id, event_type, attempt, details, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        jobId,
        eventType,
        attempt,
        stringifyJson(details),
        createdAt,
      );
  }

  private ensureProcessingTimeColumn(): void {
    const columns = this.connection.prepare("PRAGMA table_info(jobs)").all();
    if (!columns.some((column) => column["name"] === "processing_ms")) {
      this.connection.exec(
        "ALTER TABLE jobs ADD COLUMN processing_ms REAL NOT NULL DEFAULT 0",
      );
    }
  }
}

function appendUpdate(
  assignments: string[],
  values: SQLInputValue[],
  column: string,
  value: string | number | null | undefined,
): void {
  if (value !== undefined) {
    assignments.push(`${column} = ?`);
    values.push(value);
  }
}

function appendJsonUpdate(
  assignments: string[],
  values: SQLInputValue[],
  column: string,
  value: unknown,
): void {
  if (value !== undefined) {
    assignments.push(`${column} = ?`);
    values.push(stringifyJson(value));
  }
}

function optionalJson(value: unknown): string | null {
  return value === undefined ? null : stringifyJson(value);
}

function stringifyJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError("Value cannot be represented as JSON");
  }
  return json;
}

function validateAttempts(attempts: number): void {
  if (
    !Number.isInteger(attempts) ||
    attempts < 0 ||
    attempts > MAX_HEALING_RETRIES
  ) {
    throw new RangeError(`attempts must be an integer between 0 and ${MAX_HEALING_RETRIES}`);
  }
}

function validateProcessingTime(processingMs: number): void {
  if (!Number.isFinite(processingMs) || processingMs < 0) {
    throw new RangeError("processingMs must be a finite, non-negative number");
  }
}

function validateEventType(eventType: string): void {
  if (eventType.trim().length === 0) {
    throw new TypeError("eventType must not be empty");
  }
}

function textColumn(
  row: Record<string, SQLOutputValue>,
  column: string,
): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new TypeError(`Expected ${column} to be stored as text`);
  }
  return value;
}

function nullableJsonColumn(
  row: Record<string, SQLOutputValue>,
  column: string,
): unknown {
  const value = row[column];
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`Expected ${column} to be JSON text or NULL`);
  }
  return JSON.parse(value) as unknown;
}

function parseJobRow(row: Record<string, SQLOutputValue>): JobRecord {
  const errors = JSON.parse(textColumn(row, "verification_errors")) as unknown;
  return JobRecordSchema.parse({
    job_id: textColumn(row, "job_id"),
    status: textColumn(row, "status"),
    attempts: Number(row["attempts"]),
    idempotency_hash:
      row["idempotency_hash"] === null
        ? null
        : textColumn(row, "idempotency_hash"),
    processing_ms: Number(row["processing_ms"]),
    raw_ocr: nullableJsonColumn(row, "raw_ocr"),
    draft_json: nullableJsonColumn(row, "draft_json"),
    final_json: nullableJsonColumn(row, "final_json"),
    verification_errors: errors,
    created_at: textColumn(row, "created_at"),
    updated_at: textColumn(row, "updated_at"),
  });
}

function parseAuditRow(row: Record<string, SQLOutputValue>): AuditEvent {
  const details = JSON.parse(textColumn(row, "details")) as unknown;
  return AuditEventSchema.parse({
    event_id: textColumn(row, "event_id"),
    job_id: textColumn(row, "job_id"),
    event_type: textColumn(row, "event_type"),
    attempt: Number(row["attempt"]),
    details,
    created_at: textColumn(row, "created_at"),
  });
}
