import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import { createApp } from "../src/server.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

async function setup() {
  const config = loadConfig({
    MOCK_MODE: "true",
    LOG_LEVEL: "error",
    POLL_SECRET: "test-feedback-secret",
    AGENT_FEEDBACK_MIN_SAMPLES: "1",
  });
  const logger = createLogger("error");
  const db = await openTestDb();
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: null });
  const app = createApp({ config, db, bus, connectors, llm, loop, logger });
  return { app, db, config };
}

function decision(eventId: string, action: string, stage: "triage" | "final") {
  return {
    eventId,
    stage,
    action,
    priority: "HIGH",
    confidence: 80,
    rationale: "test rationale",
    model: "test",
    promptVersion: "v1",
    fallback: false,
    inputSummary: {
      ticker: "ACMR",
      sec_url: "https://www.sec.gov/Archives/edgar/data/1234567/000126000001/0001-26-000001.txt",
    },
    output: {},
  } as const;
}

test("GET /api/decisions filters by stage and action", async () => {
  const { app, db } = await setup();
  try {
    const event = makeSignal();
    await db.insertDecision(decision(event.event_id, "selected", "triage"));
    await db.insertDecision(decision(event.event_id, "alert", "final"));
    const response = await app.request("/api/decisions?stage=final&action=alert&limit=10");
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      decisions: Array<{ action: string; ticker: string; secUrl: string }>;
      count: number;
    };
    assert.equal(body.count, 1);
    assert.equal(body.decisions[0]?.action, "alert");
    assert.equal(body.decisions[0]?.ticker, "ACMR");
    assert.ok(body.decisions[0]?.secUrl.startsWith("https://www.sec.gov/"));
  } finally {
    await db.close();
  }
});

test("GET /api/decisions rejects an unknown stage", async () => {
  const { app, db } = await setup();
  try {
    const response = await app.request("/api/decisions?stage=unknown");
    assert.equal(response.status, 400);
  } finally {
    await db.close();
  }
});

test("GET /api/weights exposes all default reason codes", async () => {
  const { app, db } = await setup();
  try {
    const response = await app.request("/api/weights");
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      weights: Array<{ code: string; value: number; samples: number }>;
      min_samples: number;
    };
    assert.equal(body.weights.length, 7);
    assert.equal(body.min_samples, 1);
    assert.ok(body.weights.some((item) => item.code === "cluster" && item.value === 1));
  } finally {
    await db.close();
  }
});

test("POST /api/feedback/apply applies pending evaluations once", async () => {
  const { app, db, config } = await setup();
  try {
    const event = makeSignal({ reason_codes: ["cluster"] });
    await db.insertSignal(event, false, "alert");
    await db.insertCandidate({
      event,
      baseScore: 75,
      weightedScore: 75,
      reasonCodes: ["cluster"],
      status: "alert",
    });
    await db.upsertEvals([
      {
        eventId: event.event_id,
        ticker: event.ticker,
        horizon: config.agent.feedbackHorizon,
        entryDate: "2026-11-20",
        entryPrice: 100,
        returnPct: 0.1,
        spyReturnPct: 0.02,
        excessPct: 0.08,
        source: "synthetic",
        evaluatedAt: "2026-11-24T12:00:00.000Z",
      },
    ]);

    assert.equal((await app.request("/api/feedback/apply", { method: "POST" })).status, 401);
    const first = await app.request("/api/feedback/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-feedback-secret" },
      body: JSON.stringify({ horizon: config.agent.feedbackHorizon }),
    });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { applied: number; updated_codes: number };
    assert.equal(firstBody.applied, 1);
    assert.equal(firstBody.updated_codes, 1);

    const second = await app.request("/api/feedback/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-feedback-secret" },
      body: "{}",
    });
    const secondBody = (await second.json()) as { applied: number };
    assert.equal(secondBody.applied, 0);
  } finally {
    await db.close();
  }
});

test("GET /api/evaluations lists the newest saved horizons without credentials", async () => {
  const { app, db } = await setup();
  try {
    const event = makeSignal();
    await db.insertSignal(event);
    const row = {
      eventId: event.event_id,
      ticker: event.ticker,
      horizon: 20,
      filingDate: "2026-11-20",
      entryDate: "2026-11-20",
      entryPrice: 100,
      returnPct: 0.1,
      spyReturnPct: null,
      excessPct: null,
      source: "yahoo",
      evaluatedAt: "2026-11-24T12:00:00.000Z",
    } as const;
    const newest = { ...row, horizon: 40, evaluatedAt: "2026-11-30T12:00:00.000Z" };
    await db.upsertEvals([row, newest]);
    const response = await app.request("/api/evaluations?limit=1");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { evals: [{ ...newest, status: "alert" }], count: 1 });
  } finally {
    await db.close();
  }
});

test("POST /api/feedback/apply rejects an out-of-range horizon", async () => {
  const { app, db } = await setup();
  try {
    const response = await app.request("/api/feedback/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-feedback-secret" },
      body: JSON.stringify({ horizon: 999 }),
    });
    assert.equal(response.status, 400);
  } finally {
    await db.close();
  }
});

test("GET /favicon.svg serves the SVG icon", async () => {
  const { app, db } = await setup();
  try {
    assert.ok(
      existsSync(new URL("../public/favicon.svg", import.meta.url)),
      "favicon source must live in public/favicon.svg",
    );
    const response = await app.request("/favicon.svg");
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type")?.includes("image/svg+xml"));
    const body = await response.text();
    assert.ok(body.includes("<svg"));
    assert.ok(body.includes("#f2b35d"));

    const ico = await app.request("/favicon.ico");
    assert.equal(ico.status, 200);
    assert.ok(ico.headers.get("content-type")?.includes("image/svg+xml"));
    assert.ok((await ico.text()).includes("<svg"));
  } finally {
    await db.close();
  }
});
