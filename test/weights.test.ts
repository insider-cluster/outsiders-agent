import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import type { PostgresDb } from "../src/db-pg.ts";
import { createLogger } from "../src/logger.ts";
import { applyFeedback, weightFactor, weightedScore } from "../src/agent/weights.ts";
import type { CandidateStatus, ReasonCode } from "../src/rules/types.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

const HORIZON = 20;

function mockConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    MOCK_MODE: "true",
    LOG_LEVEL: "error",
    ...env,
  });
}

async function seed(
  db: PostgresDb,
  index: number,
  code: ReasonCode,
  excessPct: number,
  status: CandidateStatus = "alert",
): Promise<string> {
  const event = makeSignal({
    event_id: `${index}`.repeat(32).slice(0, 32),
    ticker: `W${index}`,
    reason_codes: [code],
  });
  if (status !== "silence") {
    await db.insertSignal(event, false, status === "watchlist" ? "watchlist" : "alert");
  }
  await db.insertCandidate({
    event,
    baseScore: 70,
    weightedScore: 70,
    reasonCodes: [code],
    status,
  });
  await db.upsertEvals([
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

function deps(config: AppConfig, db: PostgresDb) {
  return { config, db, logger: createLogger("error") };
}

test("positive feedback raises a weight and records the sample", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    await seed(db, 1, "cluster", 0.08);
    const result = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(result.applied, 1);
    assert.equal(result.updatedCodes, 1);
    const row = (await db.weightRows()).find((item) => item.code === "cluster");
    assert.ok(row);
    assert.equal(row.value, 1.04);
    assert.equal(row.samples, 1);
  } finally {
    await db.close();
  }
});

test("negative feedback lowers a weight and watchlist evaluations count", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    await seed(db, 2, "single_big", -0.06, "watchlist");
    const result = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(result.applied, 1);
    const row = (await db.weightRows()).find((item) => item.code === "single_big");
    assert.ok(row);
    assert.equal(row.value, 0.97);
    assert.equal(row.samples, 1);
  } finally {
    await db.close();
  }
});

test("feedback is idempotent for the same event and horizon", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    await seed(db, 3, "top_role", 0.08);
    const first = await applyFeedback(HORIZON, deps(config, db));
    const second = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(first.applied, 1);
    assert.equal(second.applied, 0);
    const row = (await db.weightRows()).find((item) => item.code === "top_role");
    assert.ok(row);
    assert.equal(row.value, 1.04);
    assert.equal(row.samples, 1);
  } finally {
    await db.close();
  }
});

test("weights are clamped between AGENT_WEIGHT_MIN and AGENT_WEIGHT_MAX", async () => {
  const config = mockConfig({ AGENT_WEIGHT_MAX: "1.01" });
  const db = await openTestDb();
  try {
    await seed(db, 4, "big_trade", 0.08);
    await seed(db, 5, "big_trade", 0.08);
    await applyFeedback(HORIZON, deps(config, db));
    const row = (await db.weightRows()).find((item) => item.code === "big_trade");
    assert.ok(row);
    assert.equal(row.value, 1.01);
    assert.equal(row.samples, 2);
  } finally {
    await db.close();
  }
});

test("below the minimum sample a weight is recorded but the factor stays 1.0", async () => {
  const config = mockConfig({ AGENT_FEEDBACK_MIN_SAMPLES: "5" });
  const db = await openTestDb();
  try {
    for (let index = 1; index <= 4; index += 1) {
      await seed(db, 10 + index, "cluster", 0.08);
      await applyFeedback(HORIZON, deps(config, db));
    }
    let row = (await db.weightRows()).find((item) => item.code === "cluster");
    assert.ok(row);
    assert.equal(row.samples, 4);
    assert.equal(weightFactor(["cluster"], await db.weightMap(), config.agent), 1);

    await seed(db, 20, "cluster", 0.08);
    await applyFeedback(HORIZON, deps(config, db));
    row = (await db.weightRows()).find((item) => item.code === "cluster");
    assert.ok(row);
    assert.equal(row.samples, 5);
    assert.ok(Math.abs(weightFactor(["cluster"], await db.weightMap(), config.agent) - row.value) < 1e-9);
  } finally {
    await db.close();
  }
});

test("silence signals never feed the weights", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    await seed(db, 30, "price_drop", 0.08, "silence");
    const result = await applyFeedback(HORIZON, deps(config, db));
    assert.equal(result.applied, 0);
    const row = (await db.weightRows()).find((item) => item.code === "price_drop");
    assert.ok(row);
    assert.equal(row.value, 1);
    assert.equal(row.samples, 0);
    assert.equal(weightedScore(80, 1.04), 83);
  } finally {
    await db.close();
  }
});
