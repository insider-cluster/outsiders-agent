import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CaptureJobManager } from "../src/admin/capture-job.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import { createLlm } from "../src/agent/llm.ts";
import { SignalBus } from "../src/bus.ts";
import { loadConfig } from "../src/config.ts";
import { createConnectors } from "../src/connectors/base.ts";
import type { PostgresDb } from "../src/db-pg.ts";
import { SecClient, type DownloadFiling } from "../src/edgar/client.ts";
import { downloadDateRange } from "../src/edgar/download.ts";
import { parseForm4 } from "../src/edgar/form4.ts";
import type { FetchLike } from "../src/http.ts";
import { createLogger } from "../src/logger.ts";
import { openTestDb, testSchema } from "./helpers.ts";

const form = readFileSync(new URL("./fixtures/purchase.xml", import.meta.url), "utf8");
const day = "2026-11-20";
const nextDay = "2026-11-21";

function index(filed: string, accessions: string[]): string {
  const stamp = filed.replaceAll("-", "");
  return ["-----", ...accessions.map((id) => `4  Acme  123456  ${stamp}  edgar/data/123456/${id}.txt`)].join("\n");
}

function manager(db: PostgresDb, fetchImpl: FetchLike, concurrency = 6) {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Outsiders Test test@example.com",
    EDGAR_DOWNLOAD_CONCURRENCY: String(concurrency),
  });
  const logger = createLogger("error");
  const edgar = new SecClient({ userAgent: config.secUserAgent, fetchImpl, logger, maxRps: 10 });
  const connectors = createConnectors({ config, db, logger });
  const loop = new AgentLoop({
    config, db, edgar, connectors, llm: createLlm(config, logger), bus: new SignalBus(), logger,
  });
  const task = {
    available: false, active: false, last_refresh_at: null, expires_at: null, error: null,
  };
  return new CaptureJobManager({
    config, db, loop, logger,
    hold: {
      async acquire() {
        task.active = true;
        return { ok: true, available: true, error: null };
      },
      async release() { task.active = false; },
      snapshot: () => ({ ...task }),
    },
  });
}

async function until<T>(get: () => T, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 6_000;
  do {
    const value = get();
    if (matches(value)) return value;
    await sleep(10);
  } while (Date.now() < deadline);
  return assert.fail("Timed out waiting for download progress");
}

test("queued downloads persist zero-purchase filings and retry only failed documents", async () => {
  const db = await openTestDb();
  const documents: string[] = [];
  let indexes = 0;
  let missing = true;
  const capture = manager(db, async (input) => {
    const path = String(input);
    if (path.endsWith(".idx")) {
      indexes += 1;
      const first = path.endsWith("20261120.idx");
      return new Response(first ? index(day, ["a", "b", "b"]) : index(nextDay, ["c"]));
    }
    const accession = path.split("/").at(-1)?.replace(".txt", "") ?? "";
    documents.push(accession);
    if (accession === "b" && missing) return new Response(null, { status: 404 });
    return new Response(accession === "c"
      ? form.replace("<transactionCode>P</transactionCode>", "<transactionCode>S</transactionCode>")
      : form);
  });
  try {
    const started = await capture.start({ mode: "download", from: day, to: nextDay });
    const id = started.request?.downloadId;
    assert.ok(id);
    const completed = await until(() => capture.status(), (status) => status.state !== "running" && !status.task.active);
    assert.equal(completed.state, "completed");
    assert.equal(completed.completed_days, 2);
    assert.deepEqual(completed.days.map((result) => result.document_errors), [1, 0]);
    assert.equal(completed.result?.totals.purchases, 1);
    assert.deepEqual(await db.filingDownloadOutcomes(id, nextDay), [{ accession: "c", error: null, purchases: 0 }]);
    assert.deepEqual([...documents].sort(), ["a", "b", "c"]);
    assert.equal(indexes, 2);

    missing = false;
    await capture.retryFailed();
    const retried = await until(() => capture.status(), (status) => status.state !== "running" && !status.task.active);
    assert.equal(retried.state, "completed");
    assert.equal(retried.result?.totals.purchases, 2);
    assert.deepEqual(retried.days.map((result) => result.document_errors), [0, 0]);
    assert.deepEqual(documents.slice(3), ["b"]);
    assert.equal(indexes, 2, "retry uses the saved index plan");
    const stats = await db.stats();
    assert.equal(stats.candidates, 0);
    assert.equal(stats.signals, 0);
    await assert.rejects(capture.retryFailed(), /no failed filings/i);
  } finally {
    await capture.shutdown();
    await db.close();
  }
});

test("an upgraded PostgreSQL schema preserves purchases and a restarted job skips downloaded filings", async (t) => {
  const { open, pool } = await testSchema(t);
  let db = await open();
  const known = parseForm4(form, { accession: "legacy", filed: day });
  await db.insertPurchases(known);
  await db.close();
  await pool.query("DROP TABLE filing_downloads, schema_migrations");
  db = await open();
  const requests: string[] = [];
  let isBlocked = true;
  const fetchImpl: FetchLike = async (input) => {
    const name = String(input).split("/").at(-1) ?? "";
    requests.push(name);
    if (name.endsWith(".idx")) return new Response(index(day, ["a", "b"]));
    if (name === "b.txt" && isBlocked) {
      return new Response("<html>Access blocked</html>", { status: 403 });
    }
    return new Response(form);
  };
  let capture = manager(db, fetchImpl, 1);
  try {
    await capture.start({ mode: "download", from: day, to: day });
    const paused = await until(() => capture.status(), (status) => status.state !== "running" && !status.task.active);
    assert.equal(paused.state, "interrupted");
    assert.match(paused.error ?? "", /403/);
    assert.equal((await db.stats()).purchases, known.length + 1);
    await capture.shutdown();
    await db.close();

    isBlocked = false;
    db = await open();
    capture = manager(db, fetchImpl, 1);
    await capture.resume();
    const resumed = await until(() => capture.status(), (status) => status.state !== "running" && !status.task.active);
    assert.equal(resumed.state, "completed");
    assert.equal(resumed.result?.totals.purchases, 2);
    assert.deepEqual(requests, ["form.20261120.idx", "a.txt", "b.txt", "b.txt"]);
    assert.equal((await db.stats()).purchases, known.length + 2);
  } finally {
    await capture.shutdown();
    await db.close();
  }
});

test("historical workers process two dates without exceeding the shared concurrency", async () => {
  const db = await openTestDb();
  let active = 0;
  let peak = 0;
  const dates = new Set<string>();
  const sec = {
    async indexFilings(date: Date) {
      const filed = date.toISOString().slice(0, 10);
      return { indexRows: 6, filings: Array.from({ length: 6 }, (_, index) => ({
        accession: `${filed}-${index}`, cik: "123456", filed,
      })) };
    },
    async downloadFiling(filing: DownloadFiling) {
      dates.add(filing.filed);
      peak = Math.max(peak, ++active);
      await sleep(15);
      active -= 1;
      return [];
    },
  } as unknown as SecClient;
  try {
    const completed: string[] = [];
    await downloadDateRange(db, sec, {
      jobId: "download", days: [day, nextDay], maxDocumentsPerDay: 6, concurrency: 6, retryFailedOnly: false,
      onDocuments(progress) { assert.ok(progress.length <= 2); },
      onDay(result) {
        assert.equal(dates.size, 2);
        assert.equal(result.documents, 6);
        completed.push(result.day);
      },
    });
    assert.equal(peak, 6);
    assert.deepEqual(completed, [day, nextDay]);
  } finally {
    await db.close();
  }
});

test("filing outcomes and purchases commit together, and a completion is not overwritten", async () => {
  const db = await openTestDb();
  try {
    const [purchase] = parseForm4(form, { accession: "a", filed: day });
    assert.ok(purchase);
    const invalid = { ...purchase, ticker: undefined as unknown as string };
    await assert.rejects(() => db.recordFilingDownload("download", day, "a", { purchases: [purchase, invalid] }));
    assert.equal((await db.stats()).purchases, 0);
    assert.deepEqual(await db.filingDownloadOutcomes("download", day), []);

    const completed = await db.recordFilingDownload("download", day, "a", { purchases: [purchase] });
    assert.deepEqual(completed, { accession: "a", purchases: 1, error: null });
    assert.deepEqual(await db.recordFilingDownload("download", day, "a", { error: "late failure" }), completed);
    assert.deepEqual(await db.filingDownloadOutcomes("download", day), [completed]);
  } finally {
    await db.close();
  }
});
