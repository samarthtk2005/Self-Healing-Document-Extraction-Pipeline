
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { Healer } from "../src/healer.js";
import { MockExtractor } from "../src/extractors/mock.js";
import { MockPreprocessor } from "../src/preprocess.js";
import { InvoiceSchema, type Invoice } from "../src/schemas/invoice.js";
import { InvoiceVerifier } from "../src/verifier.js";

const SampleScenarioSchema = z
  .object({
    name: z.string().min(1),
    initially_invalid: z.boolean(),
    expected_invoice: InvoiceSchema,
    steps: z.array(z.record(z.string(), z.unknown())).min(1).max(3),
  })
  .strict();

const SampleDatasetSchema = z.array(SampleScenarioSchema);

const benchmarkDocumentCount = 100;
const simulatedInputUsdPerMillion = 0.15;
const simulatedOutputUsdPerMillion = 0.6;

interface Scenario {
  name: string;
  initiallyInvalid: boolean;
  expectedInvoice: Invoice;
  steps: Array<Record<string, unknown>>;
}

interface ModeResult {
  autoApproved: number;
  healedApproved: number;
  dlq: number;
  caughtInvalidDocuments: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  simulatedCostUsd: number;
  correctlyApproved: number;
  approvedOutputCorrectRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  approvalRate: number;
  autoApprovalRate: number;
  healedRate: number;
  errorCatchRate: number;
}

const directory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = resolve(directory, "reports");

async function main(): Promise<void> {
  const sampleData = SampleDatasetSchema.parse(
    JSON.parse(
      await readFile(resolve(directory, "sample-dataset.json"), "utf8"),
    ) as unknown,
  );
  const datasets = [
    {
      name: "sample",
      scenarios: sampleData.map((item) => ({
        name: item.name,
        initiallyInvalid: item.initially_invalid,
        expectedInvoice: item.expected_invoice,
        steps: item.steps,
      })),
    },
    {
      name: "synthetic",
      scenarios: createSyntheticDataset(benchmarkDocumentCount),
    },
  ];
  const reports = [];

  for (const dataset of datasets) {
    const baseline = await runMode(dataset.scenarios, 0);
    const selfHealing = await runMode(dataset.scenarios, 2);
    reports.push({
      dataset: dataset.name,
      document_count: dataset.scenarios.length,
      baseline,
      self_healing: selfHealing,
    });
  }

  const report = {
    generated_at: new Date().toISOString(),
    benchmark: "offline deterministic simulation; no external model calls",
    simulated_pricing: {
      input_usd_per_million_tokens: simulatedInputUsdPerMillion,
      output_usd_per_million_tokens: simulatedOutputUsdPerMillion,
    },
    reports,
    chart_data: Object.fromEntries(
      reports.map((result) => [
        result.dataset,
        {
          labels: ["Baseline", "Self-Healing"],
          approval_rate: [
            result.baseline.approvalRate,
            result.self_healing.approvalRate,
          ],
          auto_approval_rate: [
            result.baseline.autoApprovalRate,
            result.self_healing.autoApprovalRate,
          ],
          healed_rate: [result.baseline.healedRate, result.self_healing.healedRate],
          error_catch_rate: [
            result.baseline.errorCatchRate,
            result.self_healing.errorCatchRate,
          ],
          approved_output_correct_rate: [
            result.baseline.approvedOutputCorrectRate,
            result.self_healing.approvedOutputCorrectRate,
          ],
          p50_latency_ms: [
            result.baseline.p50LatencyMs,
            result.self_healing.p50LatencyMs,
          ],
          p95_latency_ms: [
            result.baseline.p95LatencyMs,
            result.self_healing.p95LatencyMs,
          ],
          simulated_cost_usd: [
            result.baseline.simulatedCostUsd,
            result.self_healing.simulatedCostUsd,
          ],
        },
      ]),
    ),
  };

  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    resolve(outputDirectory, "benchmark.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    resolve(outputDirectory, "benchmark.md"),
    renderMarkdown(report),
    "utf8",
  );

  const synthetic = reports.find((result) => result.dataset === "synthetic");
  if (!synthetic) {
    throw new Error("Synthetic benchmark results are missing");
  }
  console.log(
    JSON.stringify(
      {
        output: outputDirectory,
        synthetic: {
          baseline: synthetic.baseline,
          self_healing: synthetic.self_healing,
        },
      },
      null,
      2,
    ),
  );
}

async function runMode(
  scenarios: Scenario[],
  maxRetries: number,
): Promise<ModeResult> {
  let autoApproved = 0;
  let healedApproved = 0;
  let dlq = 0;
  let caughtInvalidDocuments = 0;
  let correctlyApproved = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const latencies: number[] = [];

  for (const scenario of scenarios) {
    const healer = new Healer(
      new MockExtractor(),
      new MockPreprocessor(),
      new InvoiceVerifier("0.01"),
      { maxRetries, confidenceThreshold: 0.7 },
    );
    const outcome = await healer.process(
      Buffer.from(JSON.stringify({ steps: scenario.steps })),
    );
    if (outcome.status === "AUTO_APPROVED") {
      autoApproved += 1;
    } else if (outcome.status === "HEALED_APPROVED") {
      healedApproved += 1;
    } else {
      dlq += 1;
    }
    if (
      outcome.finalJson !== null &&
      matchesExpectedInvoice(outcome.finalJson, scenario.expectedInvoice)
    ) {
      correctlyApproved += 1;
    }
    if (
      scenario.initiallyInvalid &&
      outcome.history[0]?.errors.some(
        (error) => error.startsWith("math:") || error.startsWith("schema:"),
      )
    ) {
      caughtInvalidDocuments += 1;
    }
    inputTokens += outcome.tokenUsage.inputTokens;
    outputTokens += outcome.tokenUsage.outputTokens;
    latencies.push(outcome.processingMs);
  }

  const total = scenarios.length;
  const detectedErrorCount = scenarios.filter(
    (scenario) => scenario.initiallyInvalid,
  ).length;
  const totalTokens = inputTokens + outputTokens;
  const simulatedCostUsd =
    (inputTokens * simulatedInputUsdPerMillion +
      outputTokens * simulatedOutputUsdPerMillion) /
    1_000_000;
  return {
    autoApproved,
    healedApproved,
    dlq,
    caughtInvalidDocuments,
    inputTokens,
    outputTokens,
    totalTokens,
    simulatedCostUsd: round(simulatedCostUsd, 6),
    correctlyApproved,
    approvedOutputCorrectRate: ratio(
      correctlyApproved,
      autoApproved + healedApproved,
    ),
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    approvalRate: ratio(autoApproved + healedApproved, total),
    autoApprovalRate: ratio(autoApproved, total),
    healedRate: ratio(healedApproved, total),
    errorCatchRate:
      detectedErrorCount === 0
        ? 1
        : ratio(caughtInvalidDocuments, detectedErrorCount),
  };
}

function createSyntheticDataset(count: number): Scenario[] {
  const cleanCount = Math.floor(count * 0.65);
  const healedCount = Math.floor(count * 0.25);
  const dataset: Scenario[] = [];
  for (let index = 0; index < count; index += 1) {
    const expectedInvoice = makeInvoice(index);
    if (index < cleanCount) {
      dataset.push({
        name: `synthetic-${String(index + 1).padStart(3, "0")}-clean`,
        initiallyInvalid: false,
        expectedInvoice,
        steps: [{ raw_ocr: "deterministic clean mock invoice", draft: expectedInvoice }],
      });
    } else if (index < cleanCount + healedCount) {
      dataset.push({
        name: `synthetic-${String(index + 1).padStart(3, "0")}-healed`,
        initiallyInvalid: true,
        expectedInvoice,
        steps: [
          {
            raw_ocr: "deterministic first-pass total mismatch",
            draft: { ...expectedInvoice, total: "999.99" },
          },
          { raw_ocr: "deterministic corrected total", draft: expectedInvoice },
        ],
      });
    } else {
      dataset.push({
        name: `synthetic-${String(index + 1).padStart(3, "0")}-dlq`,
        initiallyInvalid: true,
        expectedInvoice,
        steps: [
          { draft: { ...expectedInvoice, total: "999.99" } },
          { draft: { ...expectedInvoice, total: "998.99" } },
          { draft: { ...expectedInvoice, total: "997.99" } },
        ],
      });
    }
  }
  return dataset;
}

function makeInvoice(index: number): Invoice {
  const amount = new Decimal(20 + (index % 80)).toFixed(2);
  const tax = new Decimal(amount).mul("0.08").toFixed(2);
  const total = new Decimal(amount).plus(tax).toFixed(2);
  return InvoiceSchema.parse({
    vendor: `Synthetic Vendor ${index % 12}`,
    invoice_number: `SYN-${String(index + 1).padStart(5, "0")}`,
    date: `2026-12-${String((index % 28) + 1).padStart(2, "0")}`,
    currency: "USD",
    line_items: [{ description: `Synthetic Item ${index % 20}`, amount }],
    subtotal: amount,
    tax,
    total,
  });
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]!;
}

function matchesExpectedInvoice(actual: unknown, expected: Invoice): boolean {
  const parsed = InvoiceSchema.safeParse(actual);
  return parsed.success && JSON.stringify(parsed.data) === JSON.stringify(expected);
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : round(numerator / denominator, 4);
}

function round(value: number, places: number): number {
  const multiplier = 10 ** places;
  return Math.round(value * multiplier) / multiplier;
}

function renderMarkdown(report: {
  generated_at: string;
  benchmark: string;
  reports: Array<{
    dataset: string;
    document_count: number;
    baseline: ModeResult;
    self_healing: ModeResult;
  }>;
}): string {
  const table = report.reports
    .map(
      ({ dataset, document_count, baseline, self_healing }) =>
        `| ${dataset} (${document_count}) | ${percent(baseline.approvalRate)} | ${percent(self_healing.approvalRate)} | ${self_healing.healedApproved} | ${percent(self_healing.errorCatchRate)} | ${self_healing.p50LatencyMs} / ${self_healing.p95LatencyMs} | $${self_healing.simulatedCostUsd.toFixed(6)} |`,
    )
    .join("\n");
  const synthetic = report.reports.find(
    (result) => result.dataset === "synthetic",
  );
  const syntheticBaseline = synthetic?.baseline;
  const syntheticHealing = synthetic?.self_healing;

  return `# Benchmark report

Generated: ${report.generated_at}

${report.benchmark}.

Synthetic token pricing assumption: input $${simulatedInputUsdPerMillion}/1M tokens; output $${simulatedOutputUsdPerMillion}/1M tokens. Latency is local wall-clock runtime and varies by machine.

| Dataset | Baseline approval | Self-healing approval | Healed docs | Error catch rate | Self-healing p50 / p95 ms | Self-healing simulated cost |
|---|---:|---:|---:|---:|---:|---:|
${table}

## Synthetic dataset details

| Mode | Auto-approved | Healed-approved | DLQ | Correct approvals | Input tokens | Output tokens | Total tokens | Simulated cost |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline | ${syntheticBaseline?.autoApproved ?? 0} | ${syntheticBaseline?.healedApproved ?? 0} | ${syntheticBaseline?.dlq ?? 0} | ${syntheticBaseline?.correctlyApproved ?? 0} | ${syntheticBaseline?.inputTokens ?? 0} | ${syntheticBaseline?.outputTokens ?? 0} | ${syntheticBaseline?.totalTokens ?? 0} | $${(syntheticBaseline?.simulatedCostUsd ?? 0).toFixed(6)} |
| Self-Healing | ${syntheticHealing?.autoApproved ?? 0} | ${syntheticHealing?.healedApproved ?? 0} | ${syntheticHealing?.dlq ?? 0} | ${syntheticHealing?.correctlyApproved ?? 0} | ${syntheticHealing?.inputTokens ?? 0} | ${syntheticHealing?.outputTokens ?? 0} | ${syntheticHealing?.totalTokens ?? 0} | $${(syntheticHealing?.simulatedCostUsd ?? 0).toFixed(6)} |

## Resume-bullet drafts (synthetic benchmark)

- Built a Node.js/TypeScript invoice extraction pipeline that approved ${percent(syntheticHealing?.approvalRate ?? 0)} of ${synthetic?.document_count ?? 0} deterministic synthetic documents, including ${syntheticHealing?.healedApproved ?? 0} healed cases; all ${syntheticHealing?.correctlyApproved ?? 0} approved outputs matched their expected invoice, and ${percent(syntheticHealing?.errorCatchRate ?? 0)} of seeded math/schema failures were detected.
- Implemented a bounded two-retry recovery loop with field confidence, region re-cropping, and DLQ routing; the benchmark routed ${syntheticHealing?.dlq ?? 0} persistently invalid documents to the DLQ rather than approving them.
- Measured local synthetic self-healing latency at p50 ${syntheticHealing?.p50LatencyMs ?? 0} ms and p95 ${syntheticHealing?.p95LatencyMs ?? 0} ms, with ${syntheticHealing?.totalTokens ?? 0} simulated tokens and $${(syntheticHealing?.simulatedCostUsd ?? 0).toFixed(6)} estimated model cost.
`;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

await main();
