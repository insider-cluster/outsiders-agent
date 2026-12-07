import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import { parseForm4 } from "../src/edgar/form4.ts";
import type { SecClient } from "../src/edgar/client.ts";
import type { Purchase } from "../src/rules/types.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

function purchase(accession: string, day: string): Purchase {
  const xml = readFileSync(new URL("./fixtures/purchase.xml", import.meta.url), "utf8");
  const row = parseForm4(xml, { accession, filed: day })[0];
  if (!row) throw new Error("fixture did not parse");
  return {
    ...row,
    accession,
    filed: day,
    tradeDate: day,
    shares: 100_000,
    price: 20,
    value: 2_000_000,
    sharesAfter: 151_000,
    stakeChangePct: 196,
  };
}

async function setup() {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Outsiders Test test@example.com",
    PRICE_ENRICH_ENABLED: "false",
    LOG_LEVEL: "error",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_CHAT_ID: "",
  });
  const logger = createLogger("error");
  const db = await openTestDb();
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const delivered: string[] = [];
  connectors.telegram.deliver = async (event) => {
    delivered.push(event.event_id);
    return { ok: true, status: "sent", chunks: 1, sent: 1, messageIds: ["1"] };
  };
  const llm = createLlm(config, logger);
  const calls: string[] = [];
  const fakeEdgar = {
    async captureDay(day: Date) {
      const stamp = day.toISOString().slice(0, 10);
      calls.push(stamp);
      const row = purchase(`acc-${stamp}`, stamp);
      return {
        day: stamp,
        indexRows: 3,
        form4Filings: 2,
        documents: 2,
        documentErrors: 0,
        indexMs: 1,
        documentsMs: 2,
        filings: [
          {
            form: "4",
            accession: row.accession,
            cik: row.issuerCik,
            filed: stamp,
            href: "",
          },
        ],
        purchases: [row],
      };
    },
  } as unknown as SecClient;
  const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: fakeEdgar });
  return { loop, db, calls, delivered };
}

test("download only stores purchases; analysis processes the selected filing dates without SEC", async () => {
  const { loop, db, calls, delivered } = await setup();
  const range = { from: "2026-11-20", to: "2026-11-21", maxDocumentsPerDay: 10 };
  try {
    const download = await loop.runBackfill({ ...range, mode: "download", deliver: true });
    assert.equal(download.totals.purchases, 2);
    const stats = await db.stats();
    assert.equal(stats.purchases, 2);
    assert.equal(stats.candidates, 0);
    assert.equal(stats.signals, 0);
    assert.equal(stats.seenFilings, 0);
    assert.deepEqual(delivered, []);

    // Analysis also works for purchases the live poller already marked as seen.
    await db.markSeenFilings([{ accession: "acc-2026-11-20", formType: "4", filed: "2026-11-20" }]);
    const unrelated = makeSignal({ ticker: "OTHER" });
    await db.insertCandidate({
      event: unrelated, status: "pending", filed: "2026-11-19",
      baseScore: 90, weightedScore: 90, reasonCodes: [],
    });
    const analysis = await loop.runBackfill({ ...range, mode: "analysis", deliver: true });
    assert.equal(analysis.totals.purchases, 2);
    assert.equal(analysis.totals.newCandidates, 1);
    assert.equal(analysis.totals.newSignals, 1);
    assert.equal(analysis.totals.delivered, 1);
    assert.equal((await db.getCandidate(unrelated.event_id))?.status, "pending");
    assert.deepEqual(calls, ["2026-11-20", "2026-11-21"]);

    const rerun = await loop.runBackfill({ ...range, mode: "analysis", deliver: true });
    assert.equal(rerun.totals.purchases, 2);
    assert.equal(rerun.totals.newSignals, 0);
    assert.deepEqual(calls, ["2026-11-20", "2026-11-21"]);
    assert.equal(delivered.length, 1);

    const repeatDownload = await loop.runBackfill({ ...range, mode: "download" });
    assert.equal(repeatDownload.totals.purchases, 0);
    assert.equal((await db.stats()).purchases, 2);
  } finally {
    await db.close();
  }
});

test("backfill replays an inclusive date range without sending Telegram", async () => {
  const { loop, db, calls } = await setup();
  try {
    const progress: number[] = [];
    const result = await loop.runBackfill(
      {
        from: "2026-11-20",
        to: "2026-11-21",
        maxDocumentsPerDay: 10,
      },
      {
        onProgress: (item) => {
          progress.push(item.completedDays);
        },
      },
    );

    assert.deepEqual(calls, ["2026-11-20", "2026-11-21"]);
    assert.equal(result.days.length, 2);
    assert.equal(result.totals.purchases, 2);
    assert.equal(result.totals.newCandidates, 1);
    assert.equal(result.totals.newSignals, 1);
    assert.equal(result.totals.delivered, 0);
    assert.ok(progress.includes(1));
    assert.ok(progress.includes(2));
    assert.equal((await db.deliveryRows()).filter((row) => row.status === "skipped").length, 1);
  } finally {
    await db.close();
  }
});

test("backfill rejects a malformed range", async () => {
  const { loop, db } = await setup();
  try {
    await assert.rejects(
      () => loop.runBackfill({ from: "2026-11-21", to: "2026-11-20", maxDocumentsPerDay: 10 }),
      /invalid date range/,
    );
  } finally {
    await db.close();
  }
});
