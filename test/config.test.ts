import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigError, loadConfig } from "../src/config.ts";

test("mock mode is the default and needs no credentials", () => {
  const config = loadConfig({});
  assert.equal(config.mockMode, true);
  assert.equal(config.port, 3000);
  assert.equal(config.dbPath, "./data/outsiders.db");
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

test("rules can be overridden without touching code", () => {
  const config = loadConfig({
    CLUSTER_DAYS: "10",
    CLUSTER_MIN_INSIDERS: "4",
    MIN_TOTAL: "750000",
    SINGLE_BIG_ENABLED: "false",
  });
  assert.equal(config.rules.clusterDays, 10);
  assert.equal(config.rules.clusterMinInsiders, 4);
  assert.equal(config.rules.minTotal, 750_000);
  assert.equal(config.rules.singleBigEnabled, false);
});

test("cluster minimum cannot be lowered below three insiders", () => {
  assert.throws(() => loadConfig({ CLUSTER_MIN_INSIDERS: "2" }), /CLUSTER_MIN_INSIDERS/);
});

test("an unknown active ruleset reports the available IDs", () => {
  assert.throws(() => loadConfig({ ACTIVE_RULESET: "2026-12-06-typo" }),
    /ACTIVE_RULESET.*2026-12-04-min-cluster-size.*2026-12-06-officer-or-breadth/);
});
