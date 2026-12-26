import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Database } from "../src/db.js";
import { DLQRouter } from "../src/dlq.js";
import { Healer } from "../src/healer.js";
import { DocumentJobService } from "../src/jobs.js";
import { MockExtractor } from "../src/extractors/mock.js";
import { MockPreprocessor } from "../src/preprocess.js";
import { InvoiceVerifier } from "../src/verifier.js";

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

describe("Express API", () => {
  it("ingests offline fixtures and exposes job audit and metrics", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_PATH: ":memory:",
      LLM_PROVIDER: "mock",
      OCR_ENGINE: "mock",
    });
    const database = new Database(":memory:");
    const healer = new Healer(
      new MockExtractor(),
      new MockPreprocessor(),
      new InvoiceVerifier(),
    );
    const services = {
      database,
      jobService: new DocumentJobService(
        database,
        healer,
        new DLQRouter(database),
      ),
      async close() {
        database.close();
      },
    };
    const server = createApp(config, services).listen(0);
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const homepage = await fetch(`${baseUrl}/`);
      expect(homepage.status).toBe(200);
      expect(homepage.headers.get("content-type")).toContain("text/html");
      expect(await homepage.text()).toContain("Turn documents into verified data.");

      const body = new FormData();
      body.append(
        "file",
        new Blob(
          [JSON.stringify({ steps: [{ raw_ocr: "offline", draft: invoice }] })],
          { type: "application/json" },
        ),
        "fixture.json",
      );
      const submitted = await fetch(`${baseUrl}/jobs`, {
        method: "POST",
        body,
      });
      expect(submitted.status).toBe(201);
      const created = (await submitted.json()) as {
        job: { job_id: string; status: string };
        audit_events: unknown[];
      };
      expect(created.job.status).toBe("AUTO_APPROVED");
      expect(created.audit_events.length).toBeGreaterThan(0);

      const retrieved = await fetch(`${baseUrl}/jobs/${created.job.job_id}`);
      expect(retrieved.status).toBe(200);
      const metrics = await fetch(`${baseUrl}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.json()).toMatchObject({
        total_jobs: 1,
        auto_approval_rate: 1,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      database.close();
    }
  });

  it("rejects requests without a file", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_PATH: ":memory:",
      LLM_PROVIDER: "mock",
      OCR_ENGINE: "mock",
    });
    const database = new Database(":memory:");
    const services = {
      database,
      jobService: new DocumentJobService(
        database,
        new Healer(
          new MockExtractor(),
          new MockPreprocessor(),
          new InvoiceVerifier(),
        ),
        new DLQRouter(database),
      ),
      async close() {
        database.close();
      },
    };
    const server = createApp(config, services).listen(0);
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/jobs`, {
        method: "POST",
      });
      expect(response.status).toBe(400);

      const imageBody = new FormData();
      imageBody.append(
        "file",
        new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
        "screenshot.png",
      );
      const imageResponse = await fetch(
        `http://127.0.0.1:${address.port}/jobs`,
        { method: "POST", body: imageBody },
      );
      expect(imageResponse.status).toBe(415);
      expect(await imageResponse.json()).toEqual({
        error:
          "Screenshot uploads require OCR_ENGINE=tesseract and LLM_PROVIDER=gemini; mock mode accepts JSON fixtures only",
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      database.close();
    }
  });

});
