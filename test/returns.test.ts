import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateSignal, evaluateSignalOutcome, syntheticSeries } from "../src/eval/returns.ts";
import { createLogger } from "../src/logger.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

const filed = "2026-01-05";
const sessions = syntheticSeries("SPY", "2026-01-04", 62).map((bar) => bar.date);
const event = makeSignal({ filing_date: filed, generated_at: "2026-04-10T12:00:00Z" });

function options(now: Date, missingStockSession?: number, filingDate = filed) {
  return {
    mockMode: false,
    priceApiUrl: "https://prices.example.test/chart",
    logger: createLogger("error"),
    now,
    fetchImpl: async (url: string | URL | Request) => {
      const requestUrl = new URL(String(url));
      assert.equal(requestUrl.searchParams.get("period1"), String(Date.parse(filingDate) / 1000));
      const benchmark = requestUrl.pathname.endsWith("/SPY");
      return Response.json({
        chart: { result: [{
          timestamp: sessions.map((date) => Date.parse(date + "T14:30:00Z") / 1000),
          indicators: {
            adjclose: [{ adjclose: sessions.map((_, i) => {
              if (!benchmark && i === missingStockSession) return null;
              return 100 + (benchmark ? i : i * 2);
            }) }],
          },
        }] },
      });
    },
  };
}

test("live evaluations use the filing close and exactly 20, 40 and 60 benchmark sessions", async () => {
  const results = await evaluateSignal(event, options(new Date("2026-04-10T23:00:00Z")));
  assert.deepEqual(results.map((row) => row.horizon), [20, 40, 60]);
  assert.ok(results.every((row) => row.filingDate === filed && row.entryDate === filed));
  assert.deepEqual(results.map((row) => row.returnPct), [0.4, 0.8, 1.2]);
  assert.deepEqual(results.map((row) => row.excessPct), [0.2, 0.4, 0.6]);
});

test("an intraday bar or missing stock exit cannot move or complete a horizon", async () => {
  const twentieth = sessions[20];
  const beforeClose = new Date(twentieth + "T20:59:00Z");
  assert.deepEqual(await evaluateSignal(event, options(beforeClose)), []);
  const afterClose = new Date(twentieth + "T21:01:00Z");
  assert.deepEqual((await evaluateSignal(event, options(afterClose))).map((row) => row.horizon), [20]);
  const nextDay = new Date(sessions[21] + "T21:01:00Z");
  assert.deepEqual(await evaluateSignal(event, options(nextDay, 20)), []);
  const partial = await evaluateSignalOutcome(event, options(new Date("2026-04-10T23:00:00Z"), 20));
  assert.equal(partial.status, "evaluated");
  assert.equal(partial.missingHorizons, 1);
  assert.deepEqual(partial.rows.map((row) => row.horizon), [40, 60]);
});

test("a Saturday filing enters on the next benchmark session", async () => {
  const filingDate = "2026-01-03";
  const saturday = makeSignal({ filing_date: filingDate });
  const config = options(new Date(sessions[20] + "T22:00:00Z"), undefined, filingDate);
  const [result] = await evaluateSignal(saturday, config);
  assert.equal(result?.filingDate, filingDate);
  assert.equal(result?.entryDate, "2026-01-05");
  assert.equal(result?.horizon, 20);
});

test("already written and immature horizons do not fetch the ticker", async () => {
  const config = options(new Date(sessions[25] + "T22:00:00Z"));
  let requests = 0;
  const result = await evaluateSignal(event, {
    ...config,
    benchmark: sessions.slice(0, 26).map((date) => ({ date, close: 100 })),
    missingHorizons: [40, 60],
    fetchImpl: async () => {
      requests += 1;
      throw new Error("immature horizon should not fetch a price");
    },
  });
  assert.deepEqual(result, []);
  assert.equal(requests, 0);
});

test("the batch recovers older filing dates, retries legacy returns and rotates stalled signals", async () => {
  const db = await openTestDb();
  try {
    const trigger = "0001234567-26-001234";
    const legacy = makeSignal({
      accession: "0009876543-26-001999",
      sec_url: "https://www.sec.gov/Archives/edgar/data/1234567/000123456726001234/" + trigger + ".txt",
    });
    const next = makeSignal({ filing_date: "2026-01-06", insider_count: 1, kind: "single_usa" });
    const noDate = makeSignal({ accession: "unknown" });
    await db.insertSignal(legacy);
    await db.insertSignal(next, false, "watchlist");
    await db.insertSignal(noDate);
    await db.markSeenFilings([{ accession: trigger, filed }, { accession: legacy.accession, filed: "2026-01-20" }]);
    await db.upsertEvals([1, 5, 20, 60].map((horizon) => ({
      eventId: legacy.event_id,
      ticker: legacy.ticker,
      horizon,
      entryDate: "2026-11-20",
      entryPrice: 100,
      returnPct: 0.1,
      spyReturnPct: 0,
      excessPct: 0.1,
      source: "yahoo",
      evaluatedAt: "2026-11-26T12:00:00Z",
    })));
    assert.deepEqual(await db.evalsForEvent(legacy.event_id), []);
    assert.deepEqual(await db.unappliedEvals(20), []);
    const [first] = await db.signalsNeedingEval(1, "2026-01-06");
    assert.equal(first?.event_id, legacy.event_id);
    assert.equal(first?.filing_date, filed);
    await db.markSignalEvalChecked(legacy.event_id, "2026-01-06T22:00:00Z");
    assert.equal((await db.signalsNeedingEval(1, "2026-01-07"))[0]?.event_id, next.event_id);
    assert.equal((await db.signalsNeedingEval(10, "2026-01-07")).length, 2);

    await db.upsertEvals([1, 5, 20, 60].map((horizon) => ({
      eventId: legacy.event_id, ticker: legacy.ticker, horizon, filingDate: filed,
      entryDate: filed, entryPrice: 100, returnPct: 0.1, spyReturnPct: 0, excessPct: 0.1,
      source: "yahoo", evaluatedAt: "2026-11-26T12:00:00Z",
    })));
    assert.deepEqual((await db.evalsForEvent(legacy.event_id)).map((row) => row.horizon), [20, 60]);
    assert.ok((await db.signalsNeedingEval(10, "2026-01-07")).some((row) => row.event_id === legacy.event_id));
  } finally {
    await db.close();
  }
});
