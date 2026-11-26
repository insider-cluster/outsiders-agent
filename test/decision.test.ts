import assert from "node:assert/strict";
import { test } from "node:test";
import type { ZodType } from "zod";

import { loadConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import { createLlm } from "../src/agent/llm.ts";
import type { JsonCompletion, JsonOptions, LlmClient, LlmRequest } from "../src/agent/llm.ts";
import { decide, fallbackDecision } from "../src/agent/decision.ts";
import type { DecisionInput } from "../src/agent/decision.ts";
import { makeSignal } from "./helpers.ts";

function mockConfig(): AppConfig {
  return loadConfig({ MOCK_MODE: "true", DB_PATH: ":memory:", LOG_LEVEL: "error" });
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
      error: output === null ? "no_value" : null,
    }),
  };
}

function input(weightedScore: number): DecisionInput {
  const event = makeSignal();
  return {
    event,
    news: [],
    baseScore: weightedScore,
    weightedScore,
    reasonCodes: event.reason_codes ?? [],
    weights: new Map(),
  };
}

test("deterministic fallback maps weighted scores to alert, watchlist and silence", async () => {
  const config = mockConfig();
  const deps = { config, llm: stubLlm(null, false), logger: createLogger("error") };
  assert.equal(fallbackDecision(input(75)).action, "alert");
  assert.equal(fallbackDecision(input(75)).priority, "ALTA");
  assert.equal(fallbackDecision(input(50)).action, "watchlist");
  assert.equal(fallbackDecision(input(50)).priority, "MEDIA");
  assert.equal(fallbackDecision(input(20)).action, "silence");
  assert.equal(fallbackDecision(input(20)).priority, "BASSA");
  const result = await decide(input(75), deps);
  assert.equal(result.action, "alert");
  assert.equal(result.fallback, true);
});

test("low confidence de-escalates an alert to watchlist", async () => {
  const config = mockConfig();
  const deps = {
    config,
    llm: stubLlm({
      action: "alert",
      priority: "ALTA",
      confidence: 50,
      rationale: "Il punteggio è alto ma la confidenza è bassa.",
    }),
    logger: createLogger("error"),
  };
  const result = await decide(input(78), deps);
  assert.equal(result.action, "watchlist");
  assert.equal(result.priority, "MEDIA");
  assert.equal(result.downgraded, true);
  assert.equal(result.originalAction, "alert");
  assert.ok(result.rationale.includes("Declassato"));
});

test("very low confidence de-escalates to silence", async () => {
  const config = mockConfig();
  const deps = {
    config,
    llm: stubLlm({
      action: "alert",
      priority: "ALTA",
      confidence: 20,
      rationale: "Dati troppo deboli.",
    }),
    logger: createLogger("error"),
  };
  const result = await decide(input(78), deps);
  assert.equal(result.action, "silence");
  assert.equal(result.priority, "BASSA");
  assert.equal(result.downgraded, true);
});

test("missing or invalid model output uses the deterministic decision", async () => {
  const config = mockConfig();
  const db = new OutsidersDb(":memory:");
  try {
    const llm = createLlm(config, createLogger("error"));
    assert.equal(llm.enabled, true);
    const result = await decide(input(85), { config, llm: stubLlm(null), logger: createLogger("error") });
    assert.equal(result.action, "alert");
    assert.equal(result.fallback, true);
    assert.equal(result.model, "deterministic");
  } finally {
    db.close();
  }
});
