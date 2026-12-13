import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { createLlm } from "../src/agent/llm.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { TelegramCommands } from "../src/connectors/telegram-commands.ts";
import type { TelegramUpdate } from "../src/connectors/telegram-commands.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

async function setup(...modelReplies: Array<string | null>) {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "123",
    TELEGRAM_ALLOWED_CHAT_IDS: "123",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://example.test",
    LOG_LEVEL: "error",
    LLM_PROVIDER: modelReplies.length === 0 ? "disabled" : "openai",
    LLM_BASE_URL: "https://model.example.test/v1",
  });
  const logger = createLogger("error");
  const db = await openTestDb();
  const modelRequests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const llm = createLlm(config, logger, async (_input, init) => {
    const content = modelReplies[modelRequests.length] ?? null;
    modelRequests.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content } }] });
  });
  const connectors = createConnectors({ config, db, logger });
  const sent: string[] = [];
  const sentBodies: unknown[] = [];
  const calls: string[] = [];
  const pollReasons: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    if (String(input).includes("/sendMessage")) {
      const body = JSON.parse(String(init?.body)) as { text?: string };
      sentBodies.push(body);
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
  return { config, db, bot, sent, sentBodies, calls, pollReasons, modelRequests };
}

function update(text: string, chatId = 123): TelegramUpdate {
  return { update_id: 1, message: { chat: { id: chatId, type: "private" }, text } };
}

test("telegram /help lists the available commands", async () => {
  const { db, bot, sent } = await setup();
  try {
    await bot.handleUpdate(update("/help"));
    assert.equal(sent.length, 1);
    for (const command of ["/status", "/signals", "/decisions", "/weights", "/config"]) {
      assert.ok(sent[0]?.includes(command), `missing ${command}`);
    }
  } finally {
    await db.close();
  }
});

test("telegram /status includes scheduler and database counters", async () => {
  const { db, bot, sent } = await setup();
  try {
    await db.insertSignal(makeSignal());
    await bot.handleUpdate(update("/status"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("Outsiders Agent"));
    assert.ok(sent[0]?.includes("polls 7"));
    assert.ok(sent[0]?.includes("1 signals"));
  } finally {
    await db.close();
  }
});

test("telegram /signals returns the latest signal with a SEC link", async () => {
  const { db, bot, sent } = await setup();
  try {
    const event = makeSignal({ ticker: "ACMR" });
    await db.insertSignal(event);
    await bot.handleUpdate(update("/signals 1"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("$ACMR"));
    assert.ok(sent[0]?.includes("https://www.sec.gov/"));
  } finally {
    await db.close();
  }
});

test("telegram /config exposes the current thresholds", async () => {
  const { db, bot, sent } = await setup();
  try {
    await bot.handleUpdate(update("/config"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("2026-12-04-min-cluster-size"));
    assert.ok(sent[0]?.includes("3 buyers in 5 days"));
    assert.ok(sent[0]?.includes("AGENT_ALERT_MIN_CONFIDENCE=65"));
  } finally {
    await db.close();
  }
});

test("telegram ignores commands from an unauthorized chat", async () => {
  const { db, bot, sent } = await setup();
  try {
    await bot.handleUpdate(update("/help", 999));
    assert.equal(sent.length, 0);
  } finally {
    await db.close();
  }
});

test("telegram /check_now triggers an asynchronous poll", async () => {
  const { db, bot, sent, pollReasons } = await setup();
  try {
    await bot.handleUpdate(update("/check_now"));
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes("Poll started"));
    assert.deepEqual(pollReasons, ["telegram"]);
  } finally {
    await db.close();
  }
});

test("telegram answers from a quoted alert without loading signals", async () => {
  const answer = "The score is < 90 & reflects the reported purchases.";
  const { db, bot, modelRequests, sentBodies } = await setup(JSON.stringify({ action: "answer", text: answer }));
  try {
    db.listSignals = () => assert.fail("quoted alert should not need a signal lookup");
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 42,
        chat: { id: 123, type: "private" },
        text: "  What does this score mean?  ",
        reply_to_message: { text: "$ACMR · score 80" },
      },
    });

    assert.equal(modelRequests.length, 1);
    const userMessage = modelRequests[0]?.messages.find((message) => message.role === "user");
    assert.ok(userMessage);
    const context = JSON.parse(userMessage.content);
    assert.equal(context.message, "What does this score mean?");
    assert.equal(context.replying_to, "$ACMR · score 80");
    assert.deepEqual(sentBodies, [{
      chat_id: "123",
      text: answer,
      reply_parameters: { message_id: 42, allow_sending_without_reply: true },
      disable_web_page_preview: true,
    }]);
  } finally {
    await db.close();
  }
});

test("telegram searches older stored signals and sends only bounded matches to the model", async () => {
  const answer = "The earliest ACMR watchlist signal in October was on October 1.";
  const filters = {
    ticker: "acmr",
    query: "Acme",
    status: "watchlist",
    generatedFrom: "2026-10-01",
    generatedBefore: "2026-11-01",
    order: "oldest",
  };
  const { db, bot, modelRequests, sent } = await setup(
    JSON.stringify({ action: "search", searches: [filters] }),
    answer,
  );
  try {
    for (const day of ["01", "02", "03", "04", "05", "06"]) {
      await db.insertSignal(makeSignal({ generated_at: `2026-10-${day}T12:00:00.000Z` }), false, "watchlist");
    }
    for (const day of ["01", "02", "03", "04", "05", "06"]) {
      await db.insertSignal(makeSignal({ generated_at: `2026-11-${day}T00:00:00.000Z` }), false, "watchlist");
    }
    await db.insertSignal(makeSignal({ generated_at: "2026-09-30T23:59:59.000Z" }), false, "watchlist");
    await db.insertSignal(makeSignal({ generated_at: "2026-10-01T00:00:00.000Z" }));
    await db.insertSignal(makeSignal({ ticker: "ROL", generated_at: "2026-10-01T00:00:00.000Z" }), false, "watchlist");
    await db.insertSignal(makeSignal({
      issuer_name: "Other issuer",
      title: "$ACMR · Other issuer",
      generated_at: "2026-10-01T00:00:00.000Z",
    }), false, "watchlist");

    await bot.handleUpdate(update("Find the earliest ACMR watchlist signals from October."));

    assert.equal(modelRequests.length, 2);
    const context = JSON.parse(modelRequests[1]?.messages[1]?.content ?? "");
    const [result] = context.search_results;
    assert.deepEqual(result.filters, filters);
    assert.equal(result.has_more, true);
    assert.equal(result.signals.length, 5);
    assert.equal(result.signals[0]?.generated_at, "2026-10-01T12:00:00.000Z");
    assert.equal(result.signals[4]?.generated_at, "2026-10-05T12:00:00.000Z");
    assert.ok(result.signals.every((signal: { ticker: string; status: string }) =>
      signal.ticker === "ACMR" && signal.status === "watchlist"));
    assert.deepEqual(sent, [answer]);
  } finally {
    await db.close();
  }
});

test("telegram does not forward unauthorized, group or bot messages to the model", async () => {
  const { db, bot, sent, modelRequests } = await setup("Hello!");
  try {
    await bot.handleUpdate(update("Hello", 999));
    await bot.handleUpdate({ message: { chat: { id: 123, type: "group" }, text: "Hello" } });
    await bot.handleUpdate({
      message: { chat: { id: 123, type: "private" }, from: { is_bot: true }, text: "Hello" },
    });
    assert.equal(modelRequests.length, 0);
    assert.equal(sent.length, 0);
  } finally {
    await db.close();
  }
});

test("telegram replies with a useful fallback when chat is unavailable", async () => {
  const disabled = await setup();
  const empty = await setup(null);
  try {
    await disabled.bot.handleUpdate(update("Hello"));
    assert.match(disabled.sent[0] ?? "", /no language model is configured.*\/help/);
    assert.equal(disabled.modelRequests.length, 0);
    await empty.bot.handleUpdate(update("Hello"));
    assert.match(empty.sent[0] ?? "", /couldn't get a reply from the model/);
  } finally {
    await disabled.db.close();
    await empty.db.close();
  }
});
