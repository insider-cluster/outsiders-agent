import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { OutsidersDb } from "../src/db.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop, enumerateCaptureDays } from "../src/agent/loop.ts";
import { createApp } from "../src/server.ts";
import { parseForm4 } from "../src/edgar/form4.ts";
import { makeSignal } from "./helpers.ts";

const AUTH = `Basic ${Buffer.from("admin:supersecret").toString("base64")}`;

function setup(password = "supersecret") {
  const config = loadConfig({
    MOCK_MODE: "true",
    DB_PATH: ":memory:",
    LOG_LEVEL: "error",
    ADMIN_PASSWORD: password,
  });
  const logger = createLogger("error");
  const db = new OutsidersDb(":memory:");
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: null });
  const app = createApp({ config, db, bus, connectors, llm, loop, logger });
  return { app, db };
}

test("admin API is disabled when ADMIN_PASSWORD is empty", async () => {
  const { app, db } = setup("");
  try {
    const response = await app.request("/api/admin/overview");
    assert.equal(response.status, 503);
    const page = await app.request("/admin");
    assert.equal(page.status, 503);
  } finally {
    db.close();
  }
});

test("admin surface requires HTTP Basic credentials", async () => {
  const { app, db } = setup();
  try {
    const unauthorized = await app.request("/api/admin/overview");
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get("www-authenticate") ?? "", /Basic/);

    const wrong = await app.request("/api/admin/overview", {
      headers: { Authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}` },
    });
    assert.equal(wrong.status, 401);

    const redirect = await app.request("/admin", { headers: { Authorization: AUTH } });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/admin/info");

    for (const path of ["/admin/info", "/admin/evaluations", "/admin/operations"]) {
      assert.equal((await app.request(path)).status, 401, path);
      const page = await app.request(path, { headers: { Authorization: AUTH } });
      assert.equal(page.status, 200, path);
      assert.match(await page.text(), /Operations console/);
    }
  } finally {
    db.close();
  }
});

test("admin overview explains a silent pipeline and lists counters", async () => {
  const { app, db } = setup();
  try {
    const response = await app.request("/api/admin/overview", { headers: { Authorization: AUTH } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      mock_mode: boolean;
      storage_bytes: number;
      diagnostics: { headline: string; items: Array<{ code: string }> };
      counts: { candidates: Record<string, number> };
      thresholds: {
        capture_max_days: number;
        capture_default_documents_per_day: number;
        capture_max_documents_per_day: number;
      };
    };
    assert.equal(body.mock_mode, true);
    assert.ok(Number.isSafeInteger(body.storage_bytes) && body.storage_bytes > 0);
    assert.ok(body.diagnostics.items.some((item) => item.code === "mock_mode"));
    assert.equal(body.thresholds.capture_max_days, 92);
    assert.equal(body.thresholds.capture_default_documents_per_day, 200);
    assert.equal(body.thresholds.capture_max_documents_per_day, 10_000);
  } finally {
    db.close();
  }
});

test("admin messages include the composed Telegram payload and delivery state", async () => {
  const { app, db } = setup();
  try {
    const signal = makeSignal({ status: "alert" });
    db.insertSignal(signal, false, "alert");
    db.recordDelivery({
      eventId: signal.event_id,
      channel: "telegram",
      chunkIndex: 0,
      status: "sent",
      messageId: "42",
    });
    const response = await app.request("/api/admin/messages", {
      headers: { Authorization: AUTH },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      messages: Array<{
        event_id: string;
        text: string;
        deliveries: Array<{ status: string; message_id: string | null }>;
      }>;
    };
    const message = body.messages.find((item) => item.event_id === signal.event_id);
    assert.ok(message);
    assert.match(message.text, /Information, not financial advice/);
    assert.equal(message.deliveries[0]?.status, "sent");
    assert.equal(message.deliveries[0]?.message_id, "42");
  } finally {
    db.close();
  }
});

test("admin search matches stored candidate and message text before limiting results", async () => {
  const { app, db } = setup();
  try {
    const older = makeSignal({
      ticker: "ORCH",
      reasons: ["Cluster detected", "Unusual orchard exposure"],
      explanation: "A 100% increase in holdings.",
    });
    const newer = makeSignal({ generated_at: "2026-11-22T12:00:00.000Z" });
    db.insertCandidate({
      event: older, status: "pending", filed: "2026-11-20",
      baseScore: 75, weightedScore: 75, reasonCodes: [],
    });
    db.insertCandidate({
      event: newer, status: "pending", filed: "2026-11-22",
      baseScore: 75, weightedScore: 75, reasonCodes: [],
    });
    db.insertSignal(older);
    db.insertSignal(newer);
    db.recordDelivery({
      eventId: older.event_id, channel: "telegram", chunkIndex: 0, status: "sent", messageId: "42",
    });
    // More recent deliveries must not displace the one for the older hit.
    for (let chunkIndex = 0; chunkIndex < 9; chunkIndex++) {
      db.recordDelivery({ eventId: newer.event_id, channel: "telegram", chunkIndex, status: "sent" });
    }

    type SearchRows = {
      candidates: Array<{ event_id: string }>;
      messages: Array<{ event_id: string; deliveries: Array<{ message_id: string }> }>;
    };
    async function get<K extends keyof SearchRows>(section: K, query: string) {
      const response = await app.request(`/api/admin/${section}?${query}`, {
        headers: { Authorization: AUTH },
      });
      assert.equal(response.status, 200);
      return await response.json() as Pick<SearchRows, K> & { count: number };
    }

    const candidates = await get("candidates", "limit=1&status=pending&q=ORCH+EXPOSURE");
    assert.equal(candidates.count, 1);
    assert.equal(candidates.candidates[0]?.event_id, older.event_id);
    assert.equal((await get("candidates", "status=rejected&q=exposure")).count, 0);
    assert.equal((await get("candidates", "limit=1&q=%20")).candidates[0]?.event_id, newer.event_id);

    const messages = await get("messages", "limit=1&q=HOLDINGS+100%25");
    assert.equal(messages.count, 1);
    assert.equal(messages.messages[0]?.event_id, older.event_id);
    assert.equal(messages.messages[0]?.deliveries[0]?.message_id, "42");
    assert.equal((await get("messages", "q=%5F%25")).count, 0);
    assert.equal((await get("messages", "limit=1")).messages[0]?.event_id, newer.event_id);
  } finally {
    db.close();
  }
});

test("capture validation rejects bad dates and mock mode", async () => {
  const { app, db } = setup();
  try {
    const invalid = await app.request("/api/admin/capture", {
      method: "POST",
      headers: { Authorization: AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "2026-13-01", to: "2026-11-20" }),
    });
    assert.equal(invalid.status, 400);

    const inverted = await app.request("/api/admin/capture", {
      method: "POST",
      headers: { Authorization: AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "2026-11-20", to: "2026-11-01" }),
    });
    assert.equal(inverted.status, 400);

    const mock = await app.request("/api/admin/capture", {
      method: "POST",
      headers: { Authorization: AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "2026-11-01", to: "2026-11-20" }),
    });
    assert.equal(mock.status, 409);

    const resume = await app.request("/api/admin/capture/resume", {
      method: "POST",
      headers: { Authorization: AUTH },
    });
    assert.equal(resume.status, 409);
    const resumeBody = (await resume.json()) as { error: string };
    assert.equal(resumeBody.error, "nothing_to_resume");

    const retryPath = "/api/admin/capture/retry";
    assert.equal((await app.request(retryPath, { method: "POST" })).status, 401);
    const retry = await app.request(retryPath, { method: "POST", headers: { Authorization: AUTH } });
    assert.equal(retry.status, 409);
    assert.equal((await retry.json() as { error: string }).error, "nothing_to_retry");
  } finally {
    db.close();
  }
});

test("enumerateCaptureDays is inclusive and rejects malformed ranges", () => {
  assert.deepEqual(enumerateCaptureDays("2026-11-20", "2026-11-22"), [
    "2026-11-20",
    "2026-11-21",
    "2026-11-22",
  ]);
  assert.deepEqual(enumerateCaptureDays("2026-11-22", "2026-11-20"), []);
  assert.deepEqual(enumerateCaptureDays("2026-02-30", "2026-03-02"), []);
});

function fixturePurchase(overrides: Record<string, unknown>) {
  const xml = readFileSync(new URL("./fixtures/purchase.xml", import.meta.url), "utf8");
  const base = parseForm4(xml, { accession: "acc", filed: "2026-11-20" })[0];
  if (!base) throw new Error("fixture did not parse");
  return { ...base, ...overrides };
}

test("admin purchase search is case-insensitive and accepts the API query", async () => {
  const { app, db } = setup();
  try {
    db.insertPurchases([
      fixturePurchase({
        accession: "search-1",
        ticker: "ACME",
        issuerName: "Acme Corporation",
        ownerName: "Alice Smith",
        role: "Chief Executive Officer",
        tradeDate: "2026-11-20",
        filed: "2026-11-20",
      }),
      fixturePurchase({
        accession: "search-2",
        ticker: "BETA",
        issuerName: "Beta Industries",
        ownerName: "Bob Jones",
        role: "Director",
        tradeDate: "2026-11-19",
        filed: "2026-11-19",
      }),
    ]);

    assert.equal(db.searchPurchases("acme").length, 1);
    assert.equal(db.searchPurchases("ALICE").length, 1);
    assert.equal(db.searchPurchases("director").length, 1);
    assert.equal(db.searchPurchases("100%").length, 0);

    const response = await app.request("/api/admin/purchases?q=alice", {
      headers: { Authorization: AUTH },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      count: number;
      query: string;
      purchases: Array<{ ticker: string; ownerName: string }>;
    };
    assert.equal(body.query, "alice");
    assert.equal(body.count, 1);
    assert.equal(body.purchases[0]?.ticker, "ACME");
    assert.equal(body.purchases[0]?.ownerName, "Alice Smith");
  } finally {
    db.close();
  }
});

test("forgetSeenFilings removes only the selected accessions", async () => {
  const { db } = setup();
  try {
    db.markSeenFilings([
      { accession: "a-1", formType: "4", filed: "2026-11-20" },
      { accession: "a-2", formType: "4", filed: "2026-11-20" },
    ]);
    const removed = db.forgetSeenFilings(["a-2", "missing"]);
    assert.equal(removed, 1);
    assert.equal(db.hasSeenFiling("a-1"), true);
    assert.equal(db.hasSeenFiling("a-2"), false);
  } finally {
    db.close();
  }
});

test("admin candidates expose the trade and filing dates", async () => {
  const { app, db } = setup();
  try {
    const event = makeSignal({ trade_date: "2026-11-24" });
    db.insertCandidate({
      event,
      baseScore: 70,
      weightedScore: 70,
      reasonCodes: event.reason_codes ?? [],
      tradeDate: "2026-11-24",
      filed: "2026-11-25",
    });
    const response = await app.request("/api/admin/candidates", {
      headers: { Authorization: AUTH },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      candidates: Array<{ event_id: string; trade_date: string; filed: string }>;
    };
    const candidate = body.candidates.find((item) => item.event_id === event.event_id);
    assert.ok(candidate);
    assert.equal(candidate.trade_date, "2026-11-24");
    assert.equal(candidate.filed, "2026-11-25");
  } finally {
    db.close();
  }
});
