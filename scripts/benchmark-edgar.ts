/**
 * Full-day EDGAR ingestion benchmark.
 *
 * Fetches the daily index and every Form 4 document for the given dates,
 * without the agent pipeline or Telegram. Run it on the Sprite so the numbers
 * reflect production network conditions:
 *
 *   node --env-file-if-exists=.env scripts/benchmark-edgar.ts 2026-11-23 2026-11-24
 */

import { loadConfig } from "../src/config.ts";
import { SecClient } from "../src/edgar/client.ts";
import { createLogger } from "../src/logger.ts";

const DATES = process.argv.slice(2).filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
if (DATES.length === 0) {
  console.error("usage: node --env-file-if-exists=.env scripts/benchmark-edgar.ts YYYY-MM-DD [...]");
  process.exit(2);
}

const config = loadConfig();
if (!config.secUserAgent || !config.secUserAgent.includes("@")) {
  console.error("SEC_USER_AGENT is required (name + email)");
  process.exit(2);
}

const limit = Math.max(
  1,
  Math.min(Number(process.env.BENCH_LIMIT ?? "10000") || 10000, 10_000),
);
const logger = createLogger(process.env.LOG_LEVEL === "debug" ? "debug" : "warn");
const client = new SecClient({
  userAgent: config.secUserAgent,
  maxRps: config.edgarMaxRps,
  concurrency: config.edgarConcurrency,
  logger,
});

const results: Array<{
  day: string;
  index_rows: number;
  form4_filings: number;
  documents: number;
  document_errors: number;
  purchases: number;
  index_ms: number;
  documents_ms: number;
  total_ms: number;
}> = [];

for (const day of DATES) {
  const startedAt = Date.now();
  const capture = await client.captureDay(new Date(`${day}T00:00:00.000Z`), limit);
  const result = {
    day,
    index_rows: capture.indexRows,
    form4_filings: capture.form4Filings,
    documents: capture.documents,
    document_errors: capture.documentErrors,
    purchases: capture.purchases.length,
    index_ms: capture.indexMs,
    documents_ms: capture.documentsMs,
    total_ms: Date.now() - startedAt,
  };
  results.push(result);
  console.log(JSON.stringify(result));
}

const measured = results.filter((result) => result.total_ms > 0);
const sum = measured.reduce((total, result) => total + result.total_ms, 0);
const max = measured.reduce((value, result) => Math.max(value, result.total_ms), 0);
const min = measured.reduce(
  (value, result) => Math.min(value, result.total_ms),
  Number.POSITIVE_INFINITY,
);
console.log(
  JSON.stringify({
    days: measured.length,
    concurrency: config.edgarConcurrency,
    max_rps: config.edgarMaxRps,
    limit,
    average_ms: measured.length > 0 ? Math.round(sum / measured.length) : 0,
    min_ms: Number.isFinite(min) ? min : 0,
    max_ms: max,
  }),
);
