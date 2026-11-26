import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { PineconeMemory } from "../src/connectors/pinecone.ts";
import { makeSignal } from "./helpers.ts";

function directPinecone(fetchImpl: typeof fetch) {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    PINECONE_API_KEY: "test-key",
    PINECONE_HOST: "outsiders-signals-abc.svc.aped-1234.pinecone.io",
    PINECONE_INDEX: "outsiders-signals",
    LOG_LEVEL: "error",
  });
  return {
    config,
    memory: new PineconeMemory({
      config: config.pinecone,
      mockMode: false,
      logger: createLogger("error"),
      fetchImpl,
    }),
  };
}

test("Pinecone direct mode uses the index host and Api-Key header", async () => {
  const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({
      url,
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (url.endsWith("/query")) {
      return Response.json({
        matches: [
          {
            id: "previous-event",
            score: 0.91,
            metadata: { ticker: "ACMR", score: 80, generated_at: "2026-11-20" },
          },
        ],
      });
    }
    return Response.json({ upsertedCount: 1 });
  }) as unknown as typeof fetch;

  const { memory } = directPinecone(fetchImpl);
  assert.equal(memory.status().status, "ready");
  assert.ok(memory.status().detail.includes("direct Pinecone"));

  const event = makeSignal();
  const similar = await memory.findSimilar(event);
  assert.equal(similar.length, 1);
  assert.equal(similar[0]?.eventId, "previous-event");
  assert.equal(requests[0]?.url, "https://outsiders-signals-abc.svc.aped-1234.pinecone.io/query");
  assert.equal(requests[0]?.headers.get("Api-Key"), "test-key");
  const queryBody = requests[0]?.body as { vector: number[]; namespace: string };
  assert.equal(queryBody.vector.length, 64);
  assert.equal(queryBody.namespace, "signals");

  await memory.remember(event);
  assert.equal(
    requests[1]?.url,
    "https://outsiders-signals-abc.svc.aped-1234.pinecone.io/vectors/upsert",
  );
  assert.equal(requests[1]?.headers.get("Api-Key"), "test-key");
});

test("Pinecone mock mode never calls the network", async () => {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  const memory = new PineconeMemory({
    config: config.pinecone,
    mockMode: true,
    logger: createLogger("error"),
    fetchImpl: (async () => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch,
  });
  assert.equal(memory.status().status, "mock");
  assert.deepEqual(await memory.findSimilar(makeSignal()), []);
});
