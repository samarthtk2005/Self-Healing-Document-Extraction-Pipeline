# Self-Healing Document Extraction Pipeline

A Node.js 26 / TypeScript MVP for extracting invoice data from scanned raster images, verifying it deterministically, retrying recoverable fields up to two times, and routing unresolved jobs to a DLQ webhook. There is no human review or edit queue.

## Architecture

```mermaid
flowchart TD
    U[Image upload] --> API[Express POST /jobs]
    API --> PRE[Sharp normalize, deskew, denoise, adaptive threshold]
    PRE --> OCR[Tesseract.js OCR and word boxes]
    OCR --> LLM[Mock, OpenAI-compatible / Groq, or Gemini]
    LLM --> V[Zod schema and Decimal verifier]
    V -->|valid and confident| DB[(SQLite jobs and audit events)]
    V -->|invalid or low confidence| H[Healer: at most 2 retries]
    H --> C[Crop fields, upscale, enhance]
    C --> OCR
    H -->|still unresolved| DLQ[DLQ status and webhook]
    DLQ --> DB
    API --> GET[GET /jobs/:id and GET /metrics]
    GET --> DB
    EVAL[Offline baseline vs healing benchmark] --> H
```

The HTTP job endpoint is synchronous in this MVP. Persisted job statuses are final outcomes: `AUTO_APPROVED`, `HEALED_APPROVED`, or `DLQ_UNRESOLVABLE`. `attempts` counts retries after the first extraction.

## Requirements and setup

- Node.js `26.x`
- npm

PowerShell:

```powershell
npm.cmd ci
Copy-Item .env.example .env
npm.cmd run dev
```

The default `.env` uses deterministic mock mode and requires no API credentials. Production builds and checks:

```powershell
npm.cmd run typecheck
npm.cmd run typecheck:test
npm.cmd run typecheck:eval
npm.cmd test
npm.cmd run build
npm.cmd start
```

For POSIX shells, replace `npm.cmd` with `npm`.

## Offline fixture mode

Mock mode deliberately accepts a JSON fixture rather than pretending to OCR an arbitrary image. This keeps local runs deterministic and prevents a mock from silently approving unrelated uploaded documents.

Submit the included sample:

```powershell
curl.exe -F "file=@eval/sample-fixture.json;type=application/json" http://localhost:3000/jobs
```

Fixture shape:

```json
{
  "steps": [
    {
      "raw_ocr": "ACME OFFICE SUPPLY ... TOTAL 27.00",
      "draft": {
        "vendor": "Acme Office Supply",
        "invoice_number": "AOS-1001",
        "date": "2026-12-01",
        "currency": "USD",
        "line_items": [{ "description": "Paper", "amount": "25.00" }],
        "subtotal": "25.00",
        "tax": "2.00",
        "total": "27.00"
      }
    }
  ]
}
```

Each later entry in `steps` supplies the deterministic output for a retry. Optional fields are `field_confidence`, normalized `field_boxes` (`left`, `top`, `width`, `height`, each in `[0,1]`), and `token_usage`. See [sample-dataset.json](./eval/sample-dataset.json) for clean, healed, and DLQ cases.

## Real OCR and hosted providers

Set these in `.env` (never commit `.env` or paste credentials into source):

```dotenv
OCR_ENGINE=tesseract
LLM_PROVIDER=openai-compatible
LLM_API_KEY=your-key
LLM_MODEL=your-model
LLM_BASE_URL=https://api.openai.com/v1
```

Groq uses the OpenAI-compatible adapter; configure its HTTPS API base URL and model. For Gemini, set `LLM_PROVIDER=gemini`, `LLM_API_KEY`, and `LLM_MODEL`. API keys are read only from environment variables, are not included in responses, and are redacted by the structured logger. Tesseract.js may download its language data the first time OCR runs; set `TESSERACT_LANGUAGE` as needed.

For Gemini screenshot uploads, set `OCR_ENGINE=tesseract` and `LLM_PROVIDER=gemini` in `.env`, then supply your own `LLM_API_KEY` and an available `LLM_MODEL`. Restart the server after changing `.env`. The real extractor accepts raster image uploads supported by Sharp (for example PNG, JPEG, WebP, TIFF, and AVIF). The current Node MVP does not render PDF pages; convert PDFs to images before upload.

## Verification, healing, and data model

- Zod requires a real `YYYY-MM-DD` date, a 3-letter uppercase currency code, non-empty identifiers, and decimal-string money values (up to 4 fractional digits). Decimal strings and `decimal.js` avoid binary floating-point invoice math.
- The verifier checks line-item sum against subtotal and `sum(line_items) + tax` against total using `VERIFICATION_TOLERANCE`.
- OCR and model confidences are combined; schema failures and failed math checks reduce affected-field confidence.
- Retries receive the exact verification errors and target only implicated/low-confidence fields. Sharp crops normalized word/field boxes when available; otherwise the retry uses an enhanced full-page image.
- Character normalization only changes `O`/`I`/`l` in money fields when the original fails the money schema and the corrected value passes it. Invoice identifiers and descriptions are never changed without a checksum rule.
- Jobs, OCR text, drafts, final JSON, errors, processing time, and append-only audit events are stored in SQLite. Audit update/delete triggers reject mutation. An idempotency hash is nullable only when required invoice-key fields could not be validated.

SQLite is Node 26's built-in `node:sqlite`; no separate SQLite daemon is needed. The service creates `data/jobs.sqlite3` by default. Keep the data directory private because OCR text and invoice fields may contain personal or financial information.

## HTTP API

Open `http://localhost:3000/` for the browser page. Upload a mock JSON fixture or, with live OCR configured, a raster image; the page displays the final extraction, verification diagnostics, audit trail, and current metrics.

| Method | Route | Behavior |
|---|---|---|
| `POST` | `/jobs` | Multipart upload with field name `file`; returns `201` with the final job, or `202` with a queued provider retry |
| `GET` | `/jobs/:id` | Returns a completed job and audit trail, queued retry status, terminal provider retry failure, or `404` |
| `GET` | `/metrics` | Status rates, attempt average, and p50/p95 stored processing latency |
| `GET` | `/health` | Liveness check |

Set `DLQ_WEBHOOK_URL` to send a JSON `document.dlq` event. Webhook delivery errors are surfaced as `502`; the DLQ state remains persisted and a `dlq.webhook.failed` audit event is recorded. No webhook is contacted when the URL is unset.

This MVP has no authentication or authorization. Keep it on localhost or a trusted network; add access controls before exposing it publicly.

## Tests and benchmark

```powershell
npm.cmd test
npm.cmd run benchmark
```

The benchmark runs the sample set and 100 deterministic synthetic invoices twice: a single-pass baseline and the two-retry healer. It writes Markdown, JSON, and chart-series data to [eval/reports/](./eval/reports/). Token usage and cost are simulated; no hosted model is called. Latency is local mock-path wall time, excludes real OCR, image decoding, HTTP and network/model latency, and is not a production performance claim.

Latest deterministic synthetic run:

| Measure | Baseline | Self-healing |
|---|---:|---:|
| Auto-approved | 65 / 100 (65%) | 65 / 100 (65%) |
| Healed-approved | 0 / 100 | 25 / 100 (25%) |
| Total approved | 65 / 100 (65%) | 90 / 100 (90%) |
| Seeded math/schema error catch rate | 35 / 35 (100%) | 35 / 35 (100%) |
| DLQ | 35 / 100 | 10 / 100 |
| Simulated tokens | 42,000 | 60,900 |
| Simulated cost | $0.011700 | $0.016965 |
| Local mock-path p50 / p95 latency | 0.128 / 0.496 ms | 0.143 / 2.301 ms |

Three quantified resume-bullet drafts, derived from that run:

- Built a Node.js/TypeScript invoice extraction pipeline that approved **90% of 100 deterministic synthetic documents**, including **25 healed cases**, while detecting **100% of 35 seeded math/schema failures**.
- Implemented field-confidence-guided recovery with a **maximum of two retries**; resolved **25** seeded failures and routed the remaining **10** to the DLQ without approving them.
- Benchmarked the offline mock pipeline at **0.143 ms p50 / 2.301 ms p95** with **60,900 simulated tokens** and **$0.016965 simulated cost**; these latency figures exclude OCR and network calls.

Re-run the benchmark before using its machine-dependent latency figures in a resume; the generated report is the source of truth.

## Docker

Create `.env` from `.env.example`, then:

```powershell
docker compose up --build
```

The API listens on port `3000`; SQLite data is persisted under `./data`.
