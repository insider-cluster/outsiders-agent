import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import type { LlmClient } from "../src/agent/llm.ts";
import { runTriage } from "../src/agent/triage.ts";
import type { TriageDeps } from "../src/agent/triage.ts";
import type { JsonCompletion, JsonOptions, LlmRequest } from "../src/agent/llm.ts";
import type { ZodType } from "zod";
import { makeSignal } from "./helpers.ts";

function mockConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    MOCK_MODE: "true",
    DB_PATH: ":memory:",
    LOG_LEVEL: "error",
    ...env,
  });
}

function deps(config: AppConfig, db: OutsidersDb, llm: LlmClient): TriageDeps {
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

function seedCandidate(
  db: OutsidersDb,
  index: number,
  score: number,
  codes: Array<"cluster" | "single_big" | "top_role"> = ["cluster", "top_role"],
): string {
  const event = makeSignal({
    event_id: `${index}`.repeat(32).slice(0, 32),
    ticker: `T${index}`,
    score,
    reason_codes: codes,
    priority: score >= 70 ? "ALTA" : score >= 45 ? "MEDIA" : "BASSA",
  });
  db.insertCandidate({
    event,
    baseScore: score,
    weightedScore: score,
    reasonCodes: codes,
  });
  return event.event_id;
}

test("mock triage selects four of five candidates and rejects one", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    const ids = [0, 1, 2, 3, 4].map((index) => seedCandidate(db, index + 1, 85 - index * 12));
    const llm = createLlm(config, createLogger("error"));
    const result = await runTriage(db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.considered.length, 5);
    assert.equal(result.selected.length, 4);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.fallback, false);
    assert.equal(new Set(result.selected.map((entry) => entry.candidateId)).size, 4);
    assert.ok(result.selected.every((entry) => ids.includes(entry.candidateId)));
    assert.equal(db.getCandidate(ids[4] ?? "")?.status, "rejected");
    for (const entry of result.selected) {
      assert.equal(db.getCandidate(entry.candidateId)?.status, "selected");
    }
  } finally {
    db.close();
  }
});

test("invalid model ids trigger the deterministic weighted fallback", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    seedCandidate(db, 1, 80);
    seedCandidate(db, 2, 50);
    seedCandidate(db, 3, 20);
    const llm = stubLlm({
      selected: [{ candidate_id: "does-not-exist", expected_value: 90, reason: "inventato" }],
      rejected: [],
    });
    const result = await runTriage(db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.fallback, true);
    assert.equal(result.selected.length, 2);
    assert.equal(result.rejected.length, 1);
    assert.ok(result.selected.every((entry) => entry.reason === "fallback deterministico"));
  } finally {
    db.close();
  }
});

test("an absent model still triages deterministically", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    seedCandidate(db, 1, 80);
    seedCandidate(db, 2, 46);
    seedCandidate(db, 3, 44);
    const llm = stubLlm(null, false);
    const result = await runTriage(db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.fallback, true);
    assert.equal(result.selected.length, 2);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0]?.expectedValue, 44);
  } finally {
    db.close();
  }
});

test("triage validates duplicates and applies the top K cap", async () => {
  const config = mockConfig({ AGENT_TRIAGE_TOP_K: "2" });
  const db = new OutsidersDb(":memory:");
  try {
    const first = seedCandidate(db, 1, 80);
    const second = seedCandidate(db, 2, 70);
    const third = seedCandidate(db, 3, 60);
    const llm = stubLlm({
      selected: [
        { candidate_id: first, expected_value: 90, reason: "primo" },
        { candidate_id: first, expected_value: 90, reason: "duplicato" },
        { candidate_id: second, expected_value: 80, reason: "secondo" },
        { candidate_id: third, expected_value: 70, reason: "terzo oltre il tetto" },
      ],
      rejected: [],
    });
    const result = await runTriage(db.pendingCandidates(20), deps(config, db, llm));
    assert.equal(result.selected.length, 2);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0]?.candidateId, third);
    assert.ok(result.rejected[0]?.reason.includes("tetto"));
  } finally {
    db.close();
  }
});
