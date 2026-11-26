import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { ExaNews } from "../src/connectors/exa.ts";

function mockExa() {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  return new ExaNews({
    config: config.exa,
    mockMode: true,
    logger: createLogger("error"),
    fetchImpl: (async () => {
      throw new Error("mock mode must not fetch");
    }) as unknown as typeof fetch,
  });
}

function realExa(fetchImpl: typeof fetch) {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    EXA_API_KEY: "test-key",
    LOG_LEVEL: "error",
  });
  return new ExaNews({
    config: config.exa,
    mockMode: false,
    logger: createLogger("error"),
    fetchImpl,
  });
}

test("mock Exa returns deterministic fixtures, capped at three unique queries", async () => {
  const items = await mockExa().searchQueries([
    "ACMR insider buying",
    "ACMR insider buying",
    "Nova Grid insider buying",
    "Orbit Materials SEC Form 4",
  ]);
  assert.equal(items.length, 6);
  assert.ok(items.every((item) => item.url.startsWith("https://news.example.invalid/")));
  assert.ok(items.every((item) => item.source === "mock-exa"));
  assert.equal(new Set(items.map((item) => item.url)).size, items.length);
});

test("real Exa deduplicates URLs across queries and isolates failures", async () => {
  const fetchImpl = (async () =>
    Response.json({
      results: [{ title: "Same story", url: "https://news.example.invalid/same" }],
    })) as unknown as typeof fetch;
  const exa = realExa(fetchImpl);
  const items = await exa.searchQueries(["one", "two", "three"]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.url, "https://news.example.invalid/same");

  const failing = realExa((async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch);
  assert.deepEqual(await failing.searchQueries(["one"]), []);
});
