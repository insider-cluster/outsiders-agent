import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import { createLlm } from "../src/agent/llm.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { TelegramCommands } from "../src/connectors/telegram-commands.ts";
import type { TelegramUpdate } from "../src/connectors/telegram-commands.ts";
import { makeSignal } from "./helpers.ts";

function setup() {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "123",
    TELEGRAM_ALLOWED_CHAT_IDS: "123",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://example.test",
    LOG_LEVEL: "error",
  });
  const logger = createLogger("error");
  const db = new OutsidersDb(":memory:");
  const llm = createLlm(config, logger);
  const connectors = createConnectors({ config, db, logger });
  const sent: string[] = [];
  const calls: string[] = [];
  const pollReasons: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    if (String(input).includes("/sendMessage")) {
      const body = JSON.parse(String(init?.body)) as { text?: string };
      if (body.text) sent.push(body.text);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    return Response.json({ ok: true, result: [] });
  }) as unknown as typeof fetch;
  const bot = new TelegramCommands({
    config,
    db,
    llm,
    connectors,
    scheduler: () => ({
      enabled: true,
      running: false,
      interval_seconds: 120,
      last_run_at: null,
      polls: 7,
      last_error: null,
    }),
    triggerPoll: async (reason) => {
      pollReasons.push(reason);
      return { accepted: true, reason: "started" };
    },
    logger,
    fetchImpl,
  });
  return { config, db, bot, sent, calls, pollReasons };
}

function update(text: string, chatId = 123): TelegramUpdate {
  return { update_id: 1, message: { chat: { id: chatId, type: "private" }, text } };
}

test("telegram /help lists the available commands", async () => {
  const { db, bot, sent } = setup();
  try {
    await bot.handleUpdate(update("/help"));
    assert.equal(sent.length, 1);
    for (const command of ["/status", "/signals", "/decisions", "/weights", "/config"]) {
      assert.ok(sent[0]?.includes(command), `missing ${command}`);
    }
  } finally {
    db.close();
  }
});

test("telegram /status includes scheduler and database counters", async () => {
  const { db, bot, sent } = setup();
  try {
    db.insertSignal(makeSignal());
    await bot.handleUpdate(update("/status"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("Outsiders Agent"));
    assert.ok(sent[0]?.includes("polls 7"));
    assert.ok(sent[0]?.includes("1 segnali"));
  } finally {
    db.close();
  }
});

test("telegram /signals returns the latest signal with a SEC link", async () => {
  const { db, bot, sent } = setup();
  try {
    const event = makeSignal({ ticker: "ACMR" });
    db.insertSignal(event);
    await bot.handleUpdate(update("/signals 1"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("$ACMR"));
    assert.ok(sent[0]?.includes("https://www.sec.gov/"));
  } finally {
    db.close();
  }
});

test("telegram /config exposes the current thresholds", async () => {
  const { db, bot, sent } = setup();
  try {
    await bot.handleUpdate(update("/config"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("CLUSTER_DAYS=5"));
    assert.ok(sent[0]?.includes("AGENT_ALERT_MIN_CONFIDENCE=65"));
  } finally {
    db.close();
  }
});

test("telegram ignores commands from an unauthorized chat", async () => {
  const { db, bot, sent } = setup();
  try {
    await bot.handleUpdate(update("/help", 999));
    assert.equal(sent.length, 0);
  } finally {
    db.close();
  }
});

test("telegram /check_now triggers an asynchronous poll", async () => {
  const { db, bot, sent, pollReasons } = setup();
  try {
    await bot.handleUpdate(update("/check_now"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("Poll avviato"));
    assert.deepEqual(pollReasons, ["telegram"]);
  } finally {
    db.close();
  }
});
