import assert from "node:assert/strict";
import { test } from "node:test";
import { makeSignal, openTestDb, testSchema } from "./helpers.ts";

test("signals.status migration preserves old rows across repeated opens", async (t) => {
  const { pool, open } = await testSchema(t);
  const event = makeSignal();
  const initial = await open();
  try {
    await initial.insertSignal(event);
  } finally {
    await initial.close();
  }
  await pool.query("ALTER TABLE signals DROP COLUMN status; DROP TABLE schema_migrations");

  for (let start = 0; start < 2; start += 1) {
    const db = await open();
    try {
      assert.equal((await db.getSignal(event.event_id))?.status, "alert");
      assert.deepEqual((await db.listSignals(10)).map((signal) => signal.status), ["alert"]);
    } finally {
      await db.close();
    }
  }
});

test("new signals default to alert and can be inserted as watchlist", async () => {
  const db = await openTestDb();
  try {
    const alert = makeSignal();
    const watch = makeSignal({ ticker: "NOVA" });
    assert.equal(await db.insertSignal(alert), true);
    assert.equal(await db.insertSignal(watch, false, "watchlist"), true);
    assert.equal((await db.getSignal(alert.event_id))?.status, "alert");
    assert.equal((await db.getSignal(watch.event_id))?.status, "watchlist");
    const statuses = new Map((await db.listSignals(10)).map((item) => [item.event_id, item.status]));
    assert.equal(statuses.get(alert.event_id), "alert");
    assert.equal(statuses.get(watch.event_id), "watchlist");
  } finally {
    await db.close();
  }
});

test("selected candidates left by an interrupted run are requeued", async () => {
  const db = await openTestDb();
  try {
    const event = makeSignal();
    await db.insertCandidate({
      event, baseScore: 70, weightedScore: 70, reasonCodes: event.reason_codes ?? [], status: "selected",
    });
    assert.equal(await db.requeueSelectedCandidates(), 1);
    assert.equal((await db.getCandidate(event.event_id))?.status, "pending");
    assert.equal(await db.requeueSelectedCandidates(), 0);
  } finally {
    await db.close();
  }
});

test("candidates are deduplicated by event id and rejected ids are final", async () => {
  const db = await openTestDb();
  try {
    const event = makeSignal();
    const input = {
      event, baseScore: 75, weightedScore: 75, reasonCodes: event.reason_codes ?? [], accession: event.accession,
    };
    assert.equal(await db.insertCandidate(input), true);
    assert.equal(await db.insertCandidate(input), false);
    assert.equal((await db.pendingCandidates(10)).length, 1);

    await db.updateCandidateStatus(event.event_id, "rejected");
    assert.equal(await db.insertCandidate(input), false);
    assert.equal((await db.pendingCandidates(10)).length, 0);
    assert.equal((await db.getCandidate(event.event_id))?.status, "rejected");
  } finally {
    await db.close();
  }
});

test("news items deduplicate by event id and URL", async () => {
  const db = await openTestDb();
  try {
    const event = makeSignal();
    const item = {
      title: "Acme insider buying", url: "https://news.example.invalid/acme", source: "test",
      publishedAt: "2026-11-20", relevance: 80, reason: "keyword ticker",
    };
    assert.equal(await db.insertNewsItems(event.event_id, [item]), 1);
    assert.equal(await db.insertNewsItems(event.event_id, [item]), 0);
    assert.equal((await db.newsForEvent(event.event_id)).length, 1);
  } finally {
    await db.close();
  }
});

test("agent decisions are listed and filterable by stage and action", async () => {
  const db = await openTestDb();
  try {
    const event = makeSignal();
    const fields = {
      eventId: event.event_id, priority: "HIGH", confidence: 80, rationale: "test rationale",
      model: "test", promptVersion: "v1", fallback: false,
      inputSummary: { ticker: event.ticker, sec_url: event.sec_url }, output: {},
    };
    await db.insertDecision({ ...fields, stage: "triage", action: "selected" });
    await db.insertDecision({ ...fields, stage: "final", action: "alert" });
    assert.equal((await db.listDecisions(10)).length, 2);
    assert.equal((await db.listDecisions(10, { stage: "final" })).length, 1);
    const [alert] = await db.listDecisions(10, { action: "alert" });
    assert.equal(alert?.ticker, event.ticker);
    assert.equal(alert?.secUrl, event.sec_url);
  } finally {
    await db.close();
  }
});

test("candidates keep both dates, list newest filing first and triage by score", async () => {
  const db = await openTestDb();
  try {
    const older = makeSignal({ ticker: "OLD", score: 80 });
    const newer = makeSignal({ ticker: "NEW", score: 60, trade_date: "2026-11-24" });
    await db.insertCandidate({
      event: older, baseScore: 80, weightedScore: 80, reasonCodes: [],
      tradeDate: "2026-11-19", filed: "2026-11-20",
    });
    await db.insertCandidate({
      event: newer, baseScore: 60, weightedScore: 60, reasonCodes: [],
      tradeDate: "2026-11-24", filed: "2026-11-25",
    });
    const rows = await db.listCandidates(undefined, 10);
    assert.deepEqual(rows.map((row) => row.event.ticker), ["NEW", "OLD"]);
    assert.equal(rows[0]?.filed, "2026-11-25");
    assert.equal(rows[0]?.tradeDate, "2026-11-24");
    assert.deepEqual((await db.pendingCandidates(10)).map((row) => row.event.ticker), ["OLD", "NEW"]);
  } finally {
    await db.close();
  }
});

test("candidate date migration is additive and idempotent on an old database", async (t) => {
  const { pool, open } = await testSchema(t);
  const event = makeSignal();
  const initial = await open();
  await initial.close();
  await pool.query(`
    ALTER TABLE candidates DROP COLUMN trade_date, DROP COLUMN filed;
    DROP TABLE schema_migrations;
  `);
  const first = await open();
  try {
    assert.equal(await first.insertCandidate({
      event, baseScore: 70, weightedScore: 70, reasonCodes: event.reason_codes ?? [],
      tradeDate: "2026-11-29", filed: "2026-11-30",
    }), true);
    const candidate = await first.getCandidate(event.event_id);
    assert.equal(candidate?.filed, "2026-11-30");
    assert.equal(candidate?.tradeDate, "2026-11-29");
  } finally {
    await first.close();
  }
  const second = await open();
  try {
    assert.equal((await second.getCandidate(event.event_id))?.tradeDate, "2026-11-29");
  } finally {
    await second.close();
  }
});
