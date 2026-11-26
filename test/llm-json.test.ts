import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { createLlm, parseJsonCandidate } from "../src/agent/llm.ts";

function llmConfig() {
  return loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    LLM_PROVIDER: "openai",
    LLM_BASE_URL: "https://llm.example.invalid/v1",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "test-model",
  });
}

function completion(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

const schema = z.object({ ok: z.boolean() });

test("parseJsonCandidate accepts plain JSON and fenced JSON code blocks", () => {
  assert.deepEqual(parseJsonCandidate('{"ok":true}'), { ok: true });
  assert.deepEqual(parseJsonCandidate('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(parseJsonCandidate('ecco il risultato:\n```\n{"ok":true}\n```'), { ok: true });
  assert.equal(parseJsonCandidate("non è json"), null);
  assert.equal(parseJsonCandidate(""), null);
});

test("completeJson repairs an invalid first response with one retry", async () => {
  const replies = ["non è json", '```json\n{"ok":true}\n```'];
  let calls = 0;
  const fetchImpl = (async () => {
    const reply = replies[calls] ?? "missing";
    calls += 1;
    return completion(reply);
  }) as unknown as typeof fetch;

  const llm = createLlm(llmConfig(), createLogger("error"), fetchImpl);
  const result = await llm.completeJson(
    { system: "test", user: "rispondi" },
    schema,
    { timeoutMs: 1_000 },
  );
  assert.equal(result.value?.ok, true);
  assert.equal(result.repaired, true);
  assert.equal(calls, 2);
});

test("completeJson returns null when both attempts are invalid", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return completion("still not json");
  }) as unknown as typeof fetch;

  const llm = createLlm(llmConfig(), createLogger("error"), fetchImpl);
  const result = await llm.completeJson(
    { system: "test", user: "rispondi" },
    schema,
    { timeoutMs: 1_000 },
  );
  assert.equal(result.value, null);
  assert.equal(result.error, "invalid_json");
  assert.equal(calls, 2);
});

test("completeJson rejects schema mismatches and falls back after repair", async () => {
  const fetchImpl = (async () => completion('{"ok":"yes"}')) as unknown as typeof fetch;
  const llm = createLlm(llmConfig(), createLogger("error"), fetchImpl);
  const result = await llm.completeJson(
    { system: "test", user: "rispondi" },
    schema,
    { timeoutMs: 1_000 },
  );
  assert.equal(result.value, null);
  assert.equal(result.error, "schema_mismatch");
});

test("OpenCode Go requests carry the x-opencode-session header", async () => {
  let captured: Record<string, string> = {};
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    captured = Object.fromEntries(headers.entries());
    return completion('{"ok":true}');
  }) as unknown as typeof fetch;
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    LLM_PROVIDER: "openai",
    LLM_BASE_URL: "https://opencode.ai/zen/go/v1",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "deepseek-v4.1-flash",
    LLM_SESSION_ID: "test-session",
  });
  const llm = createLlm(config, createLogger("error"), fetchImpl);
  const result = await llm.completeJson(
    { system: "test", user: "rispondi" },
    schema,
    { timeoutMs: 1_000 },
  );
  assert.equal(result.value?.ok, true);
  assert.equal(captured["x-opencode-session"], "test-session");
  assert.equal(captured["authorization"], "Bearer test-key");
});
