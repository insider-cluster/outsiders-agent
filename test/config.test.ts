import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigError, loadConfig } from "../src/config.ts";

test("mock mode is the default and needs no credentials", () => {
  const config = loadConfig({});
  assert.equal(config.mockMode, true);
  assert.equal(config.port, 3000);
  assert.equal(config.databaseUrl, "");
  assert.equal(config.rules.clusterDays, 5);
  assert.equal(config.rules.clusterMinInsiders, 3);
  assert.equal(config.rules.minBuyCluster, 10_000);
  assert.equal(config.rules.minTotal, 500_000);
  assert.equal(config.rules.rulesetId, "2026-12-04-min-cluster-size");
  assert.equal(config.llm.enabled, false);
});

test("real mode fails fast without a valid SEC User-Agent", () => {
  assert.throws(
    () => loadConfig({ MOCK_MODE: "false", SEC_USER_AGENT: "generic-bot" }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.message.includes("SEC_USER_AGENT"));
      assert.ok(error.message.includes("MOCK_MODE=true"));
      return true;
    },
  );
});

test("invalid numeric values report the variable name", () => {
  assert.throws(
    () => loadConfig({ PORT: "not-a-port" }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(error.message.includes("PORT"));
      return true;
    },
  );
});

test("connector gateway URLs are derived from one base", () => {
  const config = loadConfig({
    MOCK_MODE: "true",
    SPRITES_GATEWAY_URL: "https://api.sprites.dev/v1/gateway/",
    PINECONE_CONNECTION_ID: "conn_pine",
    PINECONE_INDEX: "signals",
    EXA_CONNECTION_ID: "conn_exa",
    OLLAMA_CONNECTION_ID: "conn_ollama",
    LLM_PROVIDER: "ollama",
  });
  assert.equal(
    config.pinecone.gatewayUrl,
    "https://api.sprites.dev/v1/gateway/pinecone/conn_pine",
  );
  assert.equal(config.exa.gatewayUrl, "https://api.sprites.dev/v1/gateway/exa/conn_exa");
  assert.equal(config.llm.baseUrl, "https://api.sprites.dev/v1/gateway/ollama/conn_ollama");
  assert.equal(config.llm.enabled, false, "mock mode keeps the model disabled");
});

test("legacy environment variables cannot override fixed ruleset thresholds", () => {
  const config = loadConfig({
    CLUSTER_DAYS: "10",
    CLUSTER_MIN_INSIDERS: "4",
    MIN_TOTAL: "750000",
    SINGLE_BIG_ENABLED: "false",
  });
  assert.equal(config.rules.clusterDays, 5);
  assert.equal(config.rules.clusterMinInsiders, 3);
  assert.equal(config.rules.minTotal, 500_000);
  assert.equal(config.rules.singleBigEnabled, true);
});

test("an unknown active ruleset reports the available IDs", () => {
  assert.throws(() => loadConfig({ ACTIVE_RULESET: "2026-12-06-typo" }),
    /ACTIVE_RULESET.*2026-12-04-min-cluster-size.*2026-12-06-officer-or-breadth/);
});

test("unknown booleans and invalid cross-field settings fail early", () => {
  assert.throws(() => loadConfig({ MOCK_MODE: "flase" }), /MOCK_MODE/);
  assert.throws(() => loadConfig({ AGENT_FEEDBACK_HORIZON: "21" }), /AGENT_FEEDBACK_HORIZON/);
  assert.throws(() => loadConfig({ AGENT_TRIAGE_TOP_K: "8", AGENT_TRIAGE_MAX_CANDIDATES: "7" }), /AGENT_TRIAGE_TOP_K/);
  assert.throws(() => loadConfig({ DATABASE_URL: "https://example.test/db" }), /DATABASE_URL/);
});
