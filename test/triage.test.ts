import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import type { PostgresDb } from "../src/db-pg.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import type { LlmClient } from "../src/agent/llm.ts";
import { runTriage } from "../src/agent/triage.ts";
import type { TriageDeps } from "../src/agent/triage.ts";
import type { JsonCompletion, JsonOptions, LlmRequest } from "../src/agent/llm.ts";
import type { ZodType } from "zod";
import { makeSignal, openTestDb } from "./helpers.ts";

function mockConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    MOCK_MODE: "true",
    LOG_LEVEL: "error",
    ...env,
  });
}

function deps(config: AppConfig, db: PostgresDb, llm: LlmClient): TriageDeps {
  const logger = createLogger("error");
  return {
    config,
    db,
    llm,
    logger,
    bus: new SignalBus(),
    connectors: createConnectors({ config, db, logger }),
  };
}

function stubLlm(output: unknown, enabled = true): LlmClient {
  return {
    provider: "openai",
    enabled,
    statusText: "stub",
    explain: async () => null,
    completeJson: async <T>(
      _request: LlmRequest,
      _schema: ZodType<T>,
      _options?: JsonOptions,
    ): Promise<JsonCompletion<T>> => ({
      value: output as T,
      raw: JSON.stringify(output),
      repaired: false,
      error: null,
    }),
  };
}

async function seedCandidate(
  db: PostgresDb,
  index: number,
  score: number,
  codes: Array<"cluster" | "single_big" | "top_role"> = ["cluster", "top_role"],
): Promise<string> {
  const event = makeSignal({
    event_id: `${index}`.repeat(32).slice(0, 32),
    ticker: `T${index}`,
    score,
    reason_codes: codes,
    priority: score >= 70 ? "HIGH" : score >= 45 ? "MEDIUM" : "LOW",
  });
  await db.insertCandidate({
    event,
    baseScore: score,
    weightedScore: score,
    reasonCodes: codes,
  });
  return event.event_id;
}

test("mock triage selects four of five candidates and rejects one", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    const ids = await Promise.all([0, 1, 2, 3, 4].map((index) => seedCandidate(db, index + 1, 85 - index * 12)));
    const llm = createLlm(config, createLogger("error"));
    const result = await runTriage(await db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.considered.length, 5);
    assert.equal(result.selected.length, 4);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.fallback, false);
    assert.equal(new Set(result.selected.map((entry) => entry.candidateId)).size, 4);
    assert.ok(result.selected.every((entry) => ids.includes(entry.candidateId)));
    assert.equal((await db.getCandidate(ids[4] ?? ""))?.status, "rejected");
    for (const entry of result.selected) {
      assert.equal((await db.getCandidate(entry.candidateId))?.status, "selected");
    }
  } finally {
    await db.close();
  }
});

test("invalid model ids trigger the deterministic weighted fallback", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    await seedCandidate(db, 1, 80);
    await seedCandidate(db, 2, 50);
    await seedCandidate(db, 3, 20);
    const llm = stubLlm({
      selected: [{ candidate_id: "does-not-exist", expected_value: 90, reason: "invented" }],
      rejected: [],
    });
    const result = await runTriage(await db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.fallback, true);
    assert.equal(result.selected.length, 2);
    assert.equal(result.rejected.length, 1);
    assert.ok(result.selected.every((entry) => entry.reason === "deterministic fallback"));
  } finally {
    await db.close();
  }
});

test("an absent model still triages deterministically", async () => {
  const config = mockConfig();
  const db = await openTestDb();
  try {
    await seedCandidate(db, 1, 80);
    await seedCandidate(db, 2, 46);
    await seedCandidate(db, 3, 44);
    const llm = stubLlm(null, false);
    const result = await runTriage(await db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.fallback, true);
    assert.equal(result.selected.length, 2);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0]?.expectedValue, 44);
  } finally {
    await db.close();
  }
});

test("triage validates duplicates and applies the top K cap", async () => {
  const config = mockConfig({ AGENT_TRIAGE_TOP_K: "2" });
  const db = await openTestDb();
  try {
    const first = await seedCandidate(db, 1, 80);
    const second = await seedCandidate(db, 2, 70);
    const third = await seedCandidate(db, 3, 60);
    const llm = stubLlm({
      selected: [
        { candidate_id: first, expected_value: 90, reason: "first" },
        { candidate_id: first, expected_value: 90, reason: "duplicate" },
        { candidate_id: second, expected_value: 80, reason: "second" },
        { candidate_id: third, expected_value: 70, reason: "third above the cap" },
      ],
      rejected: [],
    });
    const result = await runTriage(await db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.selected.length, 2);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0]?.candidateId, third);
    assert.ok(result.rejected[0]?.reason.includes("cap"));
  } finally {
    await db.close();
  }
});
