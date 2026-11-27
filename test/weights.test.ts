import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import { applyFeedback, weightFactor, weightedScore } from "../src/agent/weights.ts";
import type { CandidateStatus, ReasonCode } from "../src/rules/types.ts";
import { makeSignal } from "./helpers.ts";

const HORIZON = 20;

function mockConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    MOCK_MODE: "true",
    DB_PATH: ":memory:",
    LOG_LEVEL: "error",
    ...env,
  });
}

function seed(
  db: OutsidersDb,
  index: number,
  code: ReasonCode,
  excessPct: number,
  status: CandidateStatus = "alert",
): string {
  const event = makeSignal({
    event_id: `${index}`.repeat(32).slice(0, 32),
    ticker: `W${index}`,
    reason_codes: [code],
  });
  if (status !== "silence") {
    db.insertSignal(event, false, status === "watchlist" ? "watchlist" : "alert");
  }
  db.insertCandidate({
    event,
    baseScore: 70,
    weightedScore: 70,
    reasonCodes: [code],
    status,
  });
  db.upsertEvals([
    {
      eventId: event.event_id,
      ticker: event.ticker,
      horizon: HORIZON,
      entryDate: "2026-11-20",
      entryPrice: 100,
      returnPct: excessPct + 0.02,
      spyReturnPct: 0.02,
      excessPct,
      source: "synthetic",
      evaluatedAt: "2026-11-24T12:00:00.000Z",
    },
  ]);
  return event.event_id;
}

function deps(config: AppConfig, db: OutsidersDb) {
  return { config, db, logger: createLogger("error") };
}

test("positive feedback raises a weight and records the sample", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    seed(db, 1, "cluster", 0.08);
    const result = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(result.applied, 1);
    assert.equal(result.updatedCodes, 1);
    const row = db.weightRows().find((item) => item.code === "cluster");
    assert.ok(row);
    assert.equal(row.value, 1.04);
    assert.equal(row.samples, 1);
  } finally {
    db.close();
  }
});

test("negative feedback lowers a weight and watchlist evaluations count", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    seed(db, 2, "single_big", -0.06, "watchlist");
    const result = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(result.applied, 1);
    const row = db.weightRows().find((item) => item.code === "single_big");
    assert.ok(row);
    assert.equal(row.value, 0.97);
    assert.equal(row.samples, 1);
  } finally {
    db.close();
  }
});

test("feedback is idempotent for the same event and horizon", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    seed(db, 3, "top_role", 0.08);
    const first = await applyFeedback(HORIZON, deps(config, db));
    const second = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(first.applied, 1);
    assert.equal(second.applied, 0);
    const row = db.weightRows().find((item) => item.code === "top_role");
    assert.ok(row);
    assert.equal(row.value, 1.04);
    assert.equal(row.samples, 1);
  } finally {
    db.close();
  }
});

test("weights are clamped between AGENT_WEIGHT_MIN and AGENT_WEIGHT_MAX", async () => {
  const config = mockConfig({ AGENT_WEIGHT_MAX: "1.01" });
  const db = new OutsidersDb(":memory:");
  try {
    seed(db, 4, "big_trade", 0.08);
    seed(db, 5, "big_trade", 0.08);
    await applyFeedback(HORIZON, deps(config, db));
    const row = db.weightRows().find((item) => item.code === "big_trade");
    assert.ok(row);
    assert.equal(row.value, 1.01);
    assert.equal(row.samples, 2);
  } finally {
    db.close();
  }
});

test("below the minimum sample a weight is recorded but the factor stays 1.0", async () => {
  const config = mockConfig({ AGENT_FEEDBACK_MIN_SAMPLES: "5" });
  const db = new OutsidersDb(":memory:");
  try {
    for (let index = 1; index <= 4; index += 1) {
      seed(db, 10 + index, "cluster", 0.08);
      await applyFeedback(HORIZON, deps(config, db));
    }
    let row = db.weightRows().find((item) => item.code === "cluster");
    assert.ok(row);
    assert.equal(row.samples, 4);
    assert.equal(weightFactor(["cluster"], db.weightMap(), config.agent), 1);

    seed(db, 20, "cluster", 0.08);
    await applyFeedback(HORIZON, deps(config, db));
    row = db.weightRows().find((item) => item.code === "cluster");
    assert.ok(row);
    assert.equal(row.samples, 5);
    assert.ok(Math.abs(weightFactor(["cluster"], db.weightMap(), config.agent) - row.value) < 1e-9);
  } finally {
    db.close();
  }
});

test("silence signals never feed the weights", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    seed(db, 30, "price_drop", 0.08, "silence");
    const result = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(result.applied, 0);
    const row = db.weightRows().find((item) => item.code === "price_drop");
    assert.ok(row);
    assert.equal(row.value, 1);
    assert.equal(row.samples, 0);
    assert.equal(weightedScore(80, 1.04), 83);
  } finally {
    db.close();
  }
});
