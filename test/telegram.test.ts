import assert from "node:assert/strict";
import { test } from "node:test";

import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import {
  DISCLAIMER,
  MAX_LEN,
  TelegramChannel,
  formatEvent,
  splitMessage,
} from "../src/connectors/telegram.ts";
import type { SignalEvent } from "../src/rules/types.ts";

function signal(overrides: Partial<SignalEvent> = {}): SignalEvent {
  return {
    event_id: "a".repeat(32),
    generated_at: "2026-11-24T12:00:00.000Z",
    kind: "cluster_usa",
    source: "sec_form4",
    market: "US",
    currency: "USD",
    ticker: "ACMR",
    issuer_cik: "0001234567",
    issuer_name: "Acme Corporation",
    window_days: 5,
    insider_count: 3,
    total_value: 900_000,
    min_insiders: 2,
    min_total: 500_000,
    trigger_owner_name: "Jane Doe",
    trigger_value: 300_000,
    members: [],
    reasons: ["cluster di 3 insider in acquisto negli ultimi 5 giorni"],
    score: 85,
    priority: "ALTA",
    title: "$ACMR · Acme Corporation",
    summary: "3 insider di Acme hanno comprato azioni per 900k $.",
    accession: "0001-26-000001",
    sec_url: "https://www.sec.gov/Archives/edgar/data/1234567/000126000001/0001-26-000001.txt",
    ...overrides,
  };
}

test("formatEvent escapes HTML and includes the SEC link and disclaimer", () => {
  const text = formatEvent(
    signal({
      title: "<script>alert(1)</script>",
      issuer_name: "<script>alert(1)</script>",
      summary: "Acme & Co <b>compra</b>",
    }),
  );
  assert.ok(!text.includes("<script>"));
  assert.ok(text.includes("&lt;script&gt;"));
  assert.ok(text.includes("Acme &amp; Co"));
  assert.ok(text.includes("Comunicazione SEC"));
  assert.ok(text.includes("https://www.sec.gov/"));
  assert.ok(text.includes(DISCLAIMER));
});

test("splitMessage keeps every chunk under the Telegram limit", () => {
  const text = Array.from({ length: 40 }, (_, index) => `riga ${index} ${"x".repeat(180)}`).join(
    "\n",
  );
  const chunks = splitMessage(text);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= MAX_LEN, `chunk too long: ${chunk.length}`);
  }
  assert.equal(chunks.join("\n"), text);
});

test("mock delivery is deduplicated per event", async () => {
  const db = new OutsidersDb(":memory:");
  try {
    const channel = new TelegramChannel({
      config: {
        botToken: "",
        chatId: "@test",
        gatewayUrl: "",
        webhookSecret: "",
        webhookUrl: "",
      },
      db,
      mockMode: true,
      logger: createLogger("error"),
    });
    const event = signal();

    const first = await channel.deliver(event);
    assert.equal(first.ok, true);
    assert.equal(first.status, "mock");
    assert.equal(first.chunks, 1);
    assert.equal(first.sent, 1);

    const second = await channel.deliver(event);
    assert.equal(second.ok, true);
    assert.equal(second.sent, 0);
    assert.deepEqual(db.deliveredChunks(event.event_id), [0]);
    assert.equal(db.stats().deliveredSignals, 1);
  } finally {
    db.close();
  }
});
