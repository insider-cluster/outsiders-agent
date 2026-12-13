import assert from "node:assert/strict";
import { test } from "node:test";

import { createLogger } from "../src/logger.ts";
import {
  DISCLAIMER,
  MAX_LEN,
  TelegramChannel,
  formatEvent,
  splitMessage,
} from "../src/connectors/telegram.ts";
import type { SignalEvent } from "../src/rules/types.ts";
import { openTestDb } from "./helpers.ts";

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
    reasons: ["cluster of 3 insiders buying in the last 5 days"],
    score: 85,
    priority: "HIGH",
    title: "$ACMR · Acme Corporation",
    summary: "3 insiders at Acme bought shares for $900k.",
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
      summary: "Acme & Co <b>bought</b>",
    }),
  );
  assert.ok(!text.includes("<script>"));
  assert.ok(text.includes("&lt;script&gt;"));
  assert.ok(text.includes("Acme &amp; Co"));
  assert.ok(text.includes("SEC filing"));
  assert.ok(text.includes("https://www.sec.gov/"));
  assert.ok(text.includes(DISCLAIMER));
});

test("formatEvent leads with the signal title and lists the two dates separately", () => {
  const text = formatEvent(signal({
    trade_date: "2026-12-03",
    filing_date: "2026-12-06T23:30:00-05:00",
  }));
  assert.ok(text.startsWith("<b>$ACMR · Acme Corporation</b>\nBUYING CLUSTER · <b>HIGH</b>"));
  assert.ok(text.includes("Trade date: 03 Dec 2026\nFiling date: 06 Dec 2026"));
});

test("formatEvent falls back to the latest member trade date", () => {
  const text = formatEvent(
    signal({
      members: [
        {
          ownerCik: "1",
          ownerName: "Jane Doe",
          role: "CEO",
          value: 300_000,
          lastDate: "2026-11-18",
          accession: "0001-26-000001",
        },
        {
          ownerCik: "2",
          ownerName: "Marco Rossi",
          role: "Director",
          value: 200_000,
          lastDate: "2026-11-20",
          accession: "0001-26-000002",
        },
      ],
    }),
  );
  assert.ok(text.includes("Trade date: 20 Nov 2026"));
  assert.ok(!text.includes("Filing date:"));
});

test("splitMessage keeps every chunk under the Telegram limit", () => {
  const text = Array.from({ length: 40 }, (_, index) => `line ${index} ${"x".repeat(180)}`).join(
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
  const db = await openTestDb();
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
    assert.deepEqual(await db.deliveredChunks(event.event_id), [0]);
    assert.equal((await db.stats()).deliveredSignals, 1);
  } finally {
    await db.close();
  }
});
