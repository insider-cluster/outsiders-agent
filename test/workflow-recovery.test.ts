import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverQueuedAlert } from "../src/agent/delivery.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import { triagePending } from "../src/agent/triage.ts";
import { SignalBus } from "../src/bus.ts";
import { loadConfig } from "../src/config.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { discoverFilings, downloadQueuedFilings } from "../src/edgar/live-ingestion.ts";
import { createLogger } from "../src/logger.ts";
import { demoDataset } from "../src/mock/seed.ts";
import { issuerKeyOf, ownerKeyOf } from "../src/rules/cluster.ts";
import type { CorrelationUpdate } from "../src/rules/types.ts";
import { makeSignal, openTestDb, testSchema } from "./helpers.ts";

test("candidate status, audit, signal and delivery intent commit together and recover after reopening", async (t) => {
  const { open, pool } = await testSchema(t);
  const signal = makeSignal({ kind: "single_usa" });
  const correlation: CorrelationUpdate = {
    key: `single:cik:${signal.issuer_cik}:trigger-owner`,
    issuerKey: `cik:${signal.issuer_cik}`,
    lastCount: 1,
    lastTotal: signal.total_value,
    lastEventId: signal.event_id,
    expiresAt: "2026-12-31T12:00:00Z",
  };
  const input = {
    eventId: signal.event_id, event: signal, correlation, status: "alert",
    delivery: { send: true, chunks: ["message saved with the signal"] },
    decision: {
      eventId: signal.event_id, stage: "final", action: "alert", priority: "HIGH", confidence: 80,
      rationale: "test", model: "test", promptVersion: "test", fallback: false, inputSummary: {}, output: {},
    },
  } as const;
  const initial = await open();
  try {
    await initial.insertCandidate({
      event: signal, baseScore: 75, weightedScore: 75, reasonCodes: [], status: "selected", correlation,
    });
    await assert.rejects(initial.finalizeCandidate({
      ...input, decision: { ...input.decision, rationale: null as unknown as string },
    }));
    assert.equal((await initial.getCandidate(signal.event_id))?.status, "selected");
    assert.equal(await initial.getSignal(signal.event_id), null);
    assert.equal(await initial.getState(correlation.key), null);
    const committed = await Promise.all([initial.finalizeCandidate(input), initial.finalizeCandidate(input)]);
    assert.equal(committed.filter((result) => result.signalInserted).length, 1);
    assert.equal((await initial.listDecisions()).length, 1);
    assert.equal((await initial.getState(correlation.key))?.lastEventId, signal.event_id);
  } finally {
    await initial.close();
  }

  const restarted = await open();
  const logger = createLogger("error");
  try {
    const first = await deliverQueuedAlert({
      db: restarted, logger,
      send: async () => ({ ok: false, status: "failed", chunks: 1, sent: 0, messageIds: [] }),
    });
    assert.equal(first?.status, "failed");
    assert.equal(await restarted.claimDelivery(), null, "retry waits until next_attempt_at");
    await pool.query("UPDATE delivery_outbox SET next_attempt_at = now()");
    const second = await deliverQueuedAlert({
      db: restarted, logger,
      send: async (event, chunks) => {
        assert.equal(event.event_id, signal.event_id);
        assert.deepEqual(chunks, ["message saved with the signal"]);
        return { ok: true, status: "sent", chunks: 1, sent: 1, messageIds: ["1"] };
      },
    });
    assert.equal(second?.status, "sent");
    assert.equal(await restarted.claimDelivery(), null);
  } finally {
    await restarted.close();
  }
});

test("live discovery spends the document budget on unseen filings and preserves the index checkpoint", async () => {
  const db = await openTestDb();
  const old = { accession: "seen", cik: "1", filed: "2026-12-03", form: "4", href: "" };
  const newFiling = { ...old, accession: "new" };
  const indexedFiling = { ...old, accession: "index-only" };
  const fetched: string[] = [];
  const indexed: string[] = [];
  const source = {
    async discoverLatest() { return [old, newFiling]; },
    async indexFilings(day: Date) {
      indexed.push(day.toISOString().slice(0, 10));
      return { indexRows: 1, filings: [indexedFiling] };
    },
    async downloadFiling(filing: { accession: string }) {
      fetched.push(filing.accession);
      return [];
    },
  };
  try {
    await db.markSeenFilings([{ accession: old.accession, filed: old.filed }]);
    const now = new Date("2026-12-04T16:00:00Z");
    assert.deepEqual(await discoverFilings(db, source, 1, now), []);
    await downloadQueuedFilings(db, source, 1, 1);
    assert.deepEqual(fetched, [indexedFiling.accession]);
    assert.deepEqual(await discoverFilings(db, source, 1, now), []);
    await downloadQueuedFilings(db, source, 1, 1);
    assert.deepEqual(fetched, [indexedFiling.accession, newFiling.accession]);
    assert.deepEqual(indexed, ["2026-12-03"]);
    assert.equal(await db.hasSeenFiling(newFiling.accession), true);
    assert.deepEqual(await db.pendingLiveFilings(10), []);
  } finally {
    await db.close();
  }
});

test("a live filing retries download failures, then resumes analysis from the persisted download", async (t) => {
  const { open, pool } = await testSchema(t);
  const purchase = demoDataset(new Date("2026-11-24T15:00:00Z")).single;
  const filing = { accession: purchase.accession, filed: purchase.filed, cik: purchase.issuerCik, form: "4" };
  let attempts = 0;
  const source = {
    async downloadFiling() {
      attempts += 1;
      if (attempts === 1) throw new Error("provider failure");
      return [purchase];
    },
  };

  const initial = await open();
  try {
    await initial.queueLiveFilings([filing]);
    const failed = await downloadQueuedFilings(initial, source, 1, 1);
    assert.deepEqual(failed.errors, [`${filing.accession}: sec_document_failed`]);
    assert.deepEqual(await initial.pendingLiveFilings(1), []);
    await pool.query("UPDATE live_filings SET next_attempt_at = now()");
    assert.deepEqual((await downloadQueuedFilings(initial, source, 1, 1)).purchases, [purchase]);
    assert.equal(await initial.hasSeenFiling(filing.accession), false);
    await initial.deferLiveFiling(filing.accession, "filing_analysis_incomplete");
  } finally {
    await initial.close();
  }

  const restarted = await open();
  try {
    await pool.query("UPDATE live_filings SET next_attempt_at = now()");
    const resumed = await downloadQueuedFilings(restarted, source, 1, 1);
    assert.deepEqual(resumed.purchases, [purchase]);
    assert.deepEqual(resumed.filings, [filing]);
    assert.equal(attempts, 2);
    await restarted.markSeenFilings([filing]);
    assert.equal(await restarted.hasSeenFiling(filing.accession), true);
    assert.deepEqual(await restarted.pendingLiveFilings(1), []);
  } finally {
    await restarted.close();
  }
});

test("an interrupted historical candidate retains its no-delivery policy during normal triage", async () => {
  const db = await openTestDb();
  const config = loadConfig({ MOCK_MODE: "true", EVAL_ON_POLL: "false" });
  const logger = createLogger("error");
  const event = makeSignal();
  try {
    await db.insertCandidate({
      event, baseScore: 85, weightedScore: 85, reasonCodes: [], status: "selected", deliveryPolicy: "skip",
    });
    const connectors = createConnectors({ config, db, logger });
    let attempts = 0;
    connectors.telegram.deliver = async () => {
      attempts += 1;
      return { ok: true, status: "mock", chunks: 1, sent: 1, messageIds: [] };
    };
    const summary = await triagePending({
      config, db, logger, connectors, llm: createLlm(config, logger), bus: new SignalBus(),
    });
    assert.equal(summary.alerts, 1);
    assert.equal(attempts, 0);
    assert.equal((await db.getCandidate(event.event_id))?.status, "alert");
    assert.equal((await db.deliveryRows())[0]?.status, "skipped");
  } finally {
    await db.close();
  }
});

test("single-trade finalization cools down the trigger owner, even when another buyer ranks first", async () => {
  const db = await openTestDb();
  const config = loadConfig({ MOCK_MODE: "true", EVAL_ON_POLL: "false" });
  const logger = createLogger("error");
  const trigger = demoDataset(new Date("2026-11-24T15:00:00Z")).single;
  const other = { ...trigger, ownerCik: "123456", ownerName: "Another buyer", shares: 8_000, value: 800_000 };
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const loop = new AgentLoop({ config, db, logger, bus, connectors, llm: createLlm(config, logger) });
  try {
    await db.insertPurchases([
      { ...other, accession: "other-1", tradeDate: "2026-11-20" },
      { ...other, accession: "other-2", tradeDate: "2026-11-21" },
    ]);
    await loop.processPurchases([trigger], { deliver: false });
    const [candidate] = await db.listCandidates();
    assert.equal(candidate?.event.kind, "single_usa");
    assert.equal(candidate.event.members[0]?.ownerCik, other.ownerCik);
    const prefix = `single:${issuerKeyOf(trigger)}:`;
    assert.equal((await db.getState(prefix + ownerKeyOf(trigger)))?.lastEventId, candidate.eventId);
    assert.equal(await db.getState(prefix + ownerKeyOf(other)), null);
  } finally {
    await db.close();
  }
});
