import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import type { AgentJobs } from "../src/agent/jobs.ts";
import type { TelegramCommands, TelegramUpdate } from "../src/connectors/telegram-commands.ts";
import { createApp } from "../src/server.ts";

function setup() {
  const config = loadConfig({
    MOCK_MODE: "true",
    DB_PATH: ":memory:",
    LOG_LEVEL: "error",
    POLL_SECRET: "poll-secret",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://example.test",
  });
  const logger = createLogger("error");
  const db = new OutsidersDb(":memory:");
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: null });
  const pollReasons: string[] = [];
  const evalReasons: string[] = [];
  const jobs = {
    triggerPoll: async (reason: string) => {
      pollReasons.push(reason);
      return { accepted: true, run_id: "run-1", reason: "started" };
    },
    triggerEval: async (reason: string) => {
      evalReasons.push(reason);
      return { accepted: true, run_id: "eval-1", reason: "started" };
    },
    snapshot: () => ({
      running: null,
      last_run_at: null,
      last_kind: null,
      last_reason: null,
      last_poll_at_by_reason: { external: null, telegram: null, internal: null },
      last_summary: null,
      last_evaluated: null,
      last_error: null,
    }),
  } as unknown as AgentJobs;
  const updates: TelegramUpdate[] = [];
  const telegramCommands = {
    handleUpdate: async (update: TelegramUpdate) => {
      updates.push(update);
    },
  } as unknown as TelegramCommands;
  const app = createApp({
    config,
    db,
    bus,
    connectors,
    llm,
    loop,
    jobs,
    telegramCommands,
    logger,
  });
  return { app, db, pollReasons, evalReasons, updates };
}

for (const path of ["/api/poll", "/internal/poll"]) {
  test(`POST ${path} requires the poll secret and returns 202`, async () => {
    const { app, db, pollReasons } = setup();
    try {
      const unauthorized = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(unauthorized.status, 401);

      const response = await app.request(path, {
        method: "POST",
        headers: {
          Authorization: "Bearer poll-secret",
          "Content-Type": "application/json",
          "X-Trigger-Reason": "internal",
        },
        body: "{}",
      });
      assert.equal(response.status, 202);
      const body = (await response.json()) as { accepted: boolean; run_id: string };
      assert.equal(body.accepted, true);
      assert.equal(body.run_id, "run-1");
      assert.deepEqual(pollReasons, ["internal"]);
    } finally {
      db.close();
    }
  });
}

test("POST /internal/eval is asynchronous and uses the eval trigger", async () => {
  const { app, db, evalReasons } = setup();
  try {
    const response = await app.request("/internal/eval", {
      method: "POST",
      headers: {
        Authorization: "Bearer poll-secret",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(response.status, 202);
    assert.deepEqual(evalReasons, ["external"]);
  } finally {
    db.close();
  }
});

test("Telegram webhook requires its secret and dispatches updates", async () => {
  const { app, db, updates } = setup();
  try {
    const unauthorized = await app.request("/telegram/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 1, message: { chat: { id: 123 }, text: "/ping" } }),
    });
    assert.equal(unauthorized.status, 401);

    const response = await app.request("/telegram/webhook", {
      method: "POST",
      headers: {
        "X-Telegram-Bot-Api-Secret-Token": "webhook-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ update_id: 2, message: { chat: { id: 123 }, text: "/ping" } }),
    });
    assert.equal(response.status, 200);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.update_id, 2);
  } finally {
    db.close();
  }
});

test("GET /healthz exposes the jobs snapshot", async () => {
  const { app, db } = setup();
  try {
    const response = await app.request("/healthz");
    assert.equal(response.status, 200);
    const body = (await response.json()) as { jobs: { running: string | null } };
    assert.equal(body.jobs.running, null);
  } finally {
    db.close();
  }
});
