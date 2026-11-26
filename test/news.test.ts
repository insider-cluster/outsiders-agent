import assert from "node:assert/strict";
import { test } from "node:test";
import type { ZodType } from "zod";

import { createLogger } from "../src/logger.ts";
import type { JsonCompletion, JsonOptions, LlmClient, LlmRequest } from "../src/agent/llm.ts";
import {
  fallbackQueries,
  planQueries,
  selectRelevant,
  selectRelevantFallback,
} from "../src/agent/news.ts";
import type { NewsItem } from "../src/rules/types.ts";
import { makeSignal } from "./helpers.ts";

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

function deps(output: unknown, enabled = true) {
  return { llm: stubLlm(output, enabled), logger: createLogger("error") };
}

function result(index: number, title: string, url = `https://news.example.invalid/${index}`): NewsItem {
  return {
    title,
    url,
    publishedDate: "2026-11-20",
    source: "test",
    snippet: title,
  };
}

test("query planning falls back to templates under 120 characters", async () => {
  const event = makeSignal();
  const plan = await planQueries(event, deps(null, false));
  assert.equal(plan.fallback, true);
  assert.ok(plan.queries.length > 0 && plan.queries.length <= 3);
  assert.ok(plan.queries.some((query) => query.includes("ACMR")));
  assert.ok(plan.queries.some((query) => query.toLowerCase().includes("insider buying")));
  assert.ok(plan.queries.every((query) => query.length <= 120));
  assert.deepEqual(fallbackQueries(event), plan.queries);
});

test("query planning caps the model output at three queries and 120 characters", async () => {
  const long = "x".repeat(200);
  const plan = await planQueries(
    makeSignal(),
    deps({ queries: ["ACMR insider buying", "Acme news", "ACMR SEC", long] }),
  );
  assert.equal(plan.fallback, false);
  assert.equal(plan.queries.length, 3);
  assert.ok(plan.queries.every((query) => query.length <= 120));
});

test("keyword fallback selects relevant news and drops the rest", () => {
  const event = makeSignal();
  const selection = selectRelevantFallback(event, [
    result(0, "ACMR insider buying accelerates"),
    result(1, "Nvidia earnings beat expectations"),
    result(2, "Jane Doe buys Acme Corporation shares"),
  ]);
  assert.equal(selection.selected.length, 2);
  assert.equal(selection.dropped.length, 1);
  assert.equal(selection.dropped[0]?.index, 1);
  assert.ok(selection.selected.every((item) => item.relevance > 0));
});

test("invalid model indexes fall back to keyword filtering", async () => {
  const event = makeSignal();
  const results = [
    result(0, "ACMR insider buying accelerates"),
    result(1, "Nvidia earnings beat expectations"),
  ];
  const selection = await selectRelevant(
    event,
    results,
    deps({ relevant: [{ index: 99, relevance: 99, reason: "inventato" }], dropped: [] }),
  );
  assert.equal(selection.fallback, true);
  assert.equal(selection.selected.length, 1);
  assert.equal(selection.selected[0]?.url, results[0]?.url);
});

test("model selection deduplicates URLs and caps relevant items at three", async () => {
  const event = makeSignal();
  const results = [
    result(0, "ACMR one", "https://news.example.invalid/same"),
    result(1, "ACMR two", "https://news.example.invalid/same"),
    result(2, "ACMR three"),
    result(3, "ACMR four"),
    result(4, "ACMR five"),
  ];
  const selection = await selectRelevant(
    event,
    results,
    deps({
      relevant: [
        { index: 0, relevance: 90, reason: "primo" },
        { index: 1, relevance: 88, reason: "duplicato url" },
        { index: 2, relevance: 80, reason: "terzo" },
        { index: 3, relevance: 70, reason: "quarto" },
        { index: 4, relevance: 60, reason: "quinto oltre il tetto" },
      ],
      dropped: [],
    }),
  );
  assert.equal(selection.selected.length, 3);
  assert.equal(selection.selected[0]?.url, "https://news.example.invalid/same");
  assert.equal(new Set(selection.selected.map((item) => item.url)).size, 3);
});
