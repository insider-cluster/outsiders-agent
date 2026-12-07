import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import type { EvalResult, EvalSummary } from "../src/db-records.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import type { AgentJobs, TriggerResult } from "../src/agent/jobs.ts";
import type { TelegramCommands, TelegramUpdate } from "../src/connectors/telegram-commands.ts";
import { createApp } from "../src/server.ts";
import { ACTIVE_RULESET_STATE_KEY, DEFAULT_RULESET } from "../src/rules/registry.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

async function setup(
  evalResult: TriggerResult = { accepted: true, run_id: "eval-1", reason: "started" },
  pollResult: TriggerResult = { accepted: true, run_id: "run-1", reason: "started" },
) {
  const config = loadConfig({
    MOCK_MODE: "true",
    LOG_LEVEL: "error",
    POLL_SECRET: "poll-secret",
    ADMIN_PASSWORD: "admin-test-password",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://example.test",
  });
  const logger = createLogger("error");
  const db = await openTestDb();
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: null });
  const pollReasons: string[] = [];
  const evalReasons: string[] = [];
  const jobs = {
    triggerPoll: async (reason: string) => {
      pollReasons.push(reason);
      return pollResult;
    },
    triggerEval: async (reason: string) => {
      evalReasons.push(reason);
      return evalResult;
    },
    evaluationStatus: () => ({ running: null, last_run: null }),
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

test("the canonical poll route reports busy and the legacy alias keeps its status", async () => {
  const result = { accepted: false, reason: "already_running:capture" };
  const { app, db } = await setup(undefined, result);
  try {
    const options = { method: "POST", headers: { Authorization: "Bearer poll-secret" } };
    const response = await app.request("/api/poll", options);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), result);
    assert.equal((await app.request("/internal/poll", options)).status, 202);
  } finally {
    await db.close();
  }
});

for (const path of ["/api/poll", "/internal/poll"]) {
  test(`POST ${path} requires the poll secret and returns 202`, async () => {
    const { app, db, pollReasons } = await setup();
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
      await db.close();
    }
  });
}

test("POST /internal/eval is asynchronous and uses the eval trigger", async () => {
  const { app, db, evalReasons } = await setup();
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
    await db.close();
  }
});

test("POST /api/eval requires the secret and exposes retryable scheduling failures", async (t) => {
  for (const [status, result] of [
    [202, { accepted: true, run_id: "eval-1", reason: "started" }],
    [409, { accepted: false, reason: "already_running:poll" }],
    [503, { accepted: false, reason: "sprite_task_unavailable" }],
  ] as const) {
    await t.test(`response ${status}`, async () => {
      const { app, db, evalReasons } = await setup(result);
      try {
        const unauthorized = await app.request("/api/eval", { method: "POST" });
        assert.equal(unauthorized.status, 401);
        assert.deepEqual(evalReasons, []);

        const response = await app.request("/api/eval", {
          method: "POST",
          headers: { Authorization: "Bearer poll-secret" },
        });
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), result);
        assert.deepEqual(evalReasons, ["external"]);
      } finally {
        await db.close();
      }
    });
  }
});

test("admin evaluation routes use Basic auth and require the action header for a run", async () => {
  const { app, db, evalReasons } = await setup();
  const path = "/api/admin/evaluations";
  const auth = { Authorization: "Basic " + Buffer.from("admin:admin-test-password").toString("base64") };
  try {
    assert.equal((await app.request(path)).status, 401);
    assert.equal((await app.request(path, { method: "POST", headers: { "X-Outsiders-Action": "evaluate" } })).status, 401);
    const status = await app.request(path, { headers: auth });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { running: null, last_run: null });
    assert.equal((await app.request(path, { method: "POST", headers: auth })).status, 400);
    assert.deepEqual(evalReasons, []);

    const triggered = await app.request(path, {
      method: "POST",
      headers: { ...auth, "X-Outsiders-Action": "evaluate" },
    });
    assert.equal(triggered.status, 202);
    assert.deepEqual(evalReasons, ["admin"]);
  } finally {
    await db.close();
  }
});

test("the scheduled route rejects a stale session and acknowledges a completed session", async () => {
  const { app, db, evalReasons } = await setup({ accepted: false, reason: "already_evaluated" });
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const trigger = (session: string) => app.request("/api/eval", {
    method: "POST",
    headers: { Authorization: "Bearer poll-secret", "X-Evaluation-Session": session },
  });
  try {
    assert.equal((await trigger("2020-01-01")).status, 400);
    assert.deepEqual(evalReasons, []);
    assert.equal((await trigger(today)).status, 200);
    assert.deepEqual(evalReasons, ["external"]);
  } finally {
    await db.close();
  }
});

test("the evaluation dashboard paginates and averages each cohort, and keeps proposals read-only", async () => {
  const { app, db, evalReasons } = await setup();
  const headers = { Authorization: "Basic " + Buffer.from("admin:admin-test-password").toString("base64") };
  const reportPath = "/api/admin/evaluations/report?horizon=20";
  const proposalPath = "/api/admin/evaluations/proposals?horizon=20";
  const readReport = async (path: string) => {
    const response = await app.request(path, { headers });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ evals: EvalResult[]; summary: EvalSummary; rules: unknown; weights: unknown }>;
  };
  try {
    assert.equal((await app.request("/admin")).status, 401);
    assert.equal((await app.request("/admin/evaluations")).status, 401);
    assert.equal((await app.request("/admin/evaluations", { headers })).status, 200);
    assert.equal((await app.request(reportPath)).status, 401);
    for (let i = 0; i <= 30; i += 1) {
      const signal = makeSignal({ event_id: i.toString(16).padStart(32, "0") });
      await db.insertSignal(signal, false, i === 30 ? "watchlist" : "alert");
      await db.upsertEvals([{
        eventId: signal.event_id, ticker: signal.ticker, horizon: 20, entryDate: "2026-01-01",
        entryPrice: 100, returnPct: i / 100, spyReturnPct: i ? 0 : null,
        excessPct: i ? i / 100 : null, source: "synthetic", evaluatedAt: "2026-12-01T00:00:00Z",
      }]);
    }
    const first = await readReport(reportPath);
    const second = await readReport(reportPath + "&offset=25");
    assert.equal(first.evals.length, 25);
    assert.equal(second.evals.length, 6);
    assert.equal(first.summary.total, 31);
    assert.equal(first.summary.comparable, 30);
    assert.equal(first.summary.avgReturn?.toFixed(3), "0.150");
    assert.equal(first.summary.avgExcess?.toFixed(3), "0.155");
    assert.deepEqual(second.summary, first.summary);
    assert.ok(second.evals.some((row) => row.status === "watchlist"));
    const watchlist = await readReport(reportPath + "&cohort=watchlist");
    assert.deepEqual(watchlist.evals.map((row) => row.status), ["watchlist"]);
    assert.deepEqual(watchlist.summary, { total: 1, comparable: 1, avgReturn: 0.3, avgExcess: 0.3 });
    const empty = await readReport("/api/admin/evaluations/report?horizon=40");
    assert.deepEqual(empty.summary, { total: 0, comparable: 0, avgReturn: null, avgExcess: null });

    assert.equal((await app.request(proposalPath, { method: "POST", headers })).status, 400);
    const proposal = await app.request(proposalPath, {
      method: "POST",
      headers: { ...headers, "X-Outsiders-Action": "propose-rules" },
    });
    assert.equal(proposal.status, 200);
    const { ideas } = await proposal.json() as { ideas: Array<{ validation: string }> };
    assert.ok(ideas[0]?.validation);
    const after = await readReport(reportPath);
    assert.deepEqual(after.rules, first.rules);
    assert.deepEqual(after.weights, first.weights);
    assert.deepEqual(after.summary, first.summary);
    assert.deepEqual(evalReasons, []);
  } finally {
    await db.close();
  }
});

test("the rules catalog requires admin auth and identifies the active version", async () => {
  const { app, db } = await setup();
  const headers = { Authorization: "Basic " + Buffer.from("admin:admin-test-password").toString("base64") };
  try {
    assert.equal((await app.request("/admin/rules")).status, 401);
    assert.equal((await app.request("/api/admin/rules")).status, 401);
    assert.match(await (await app.request("/admin/rules", { headers })).text(), /id="admin-rules"/);
    const response = await app.request("/api/admin/rules", { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const catalog = await response.json() as {
      active: string;
      rulesets: Array<{ id: string; description: { cluster: string; single: string }; code: { cluster: string; single: string } }>;
    };
    assert.equal(catalog.active, "2026-12-04-min-cluster-size");
    const active = catalog.rulesets.find((ruleset) => ruleset.id === catalog.active);
    const alternative = catalog.rulesets.find((ruleset) => ruleset.id === "2026-12-06-officer-or-breadth");
    assert.ok(active && alternative);
    assert.equal(Object.hasOwn(active, "confirmation"), false);
    assert.equal(Object.hasOwn(alternative, "confirmation"), false);
    assert.match(active.description.cluster, /3 distinct buyers/);
    assert.match(alternative.description.cluster, /qualifying Form 4 officer/);
    assert.match(active.code.cluster, /qualityMinimumCluster\(/);
    assert.doesNotMatch(active.code.cluster, /isOfficer|tradeDates/);
    assert.match(active.code.single, /isLeader \|\| isFirstBuy \|\| increasedStake/);
    assert.match(alternative.code.cluster, /"minTradeDates": 2[\s\S]*qualityMinimumCluster\(/);
    assert.match(alternative.code.single, /qualitySingleTrade\(/);
    assert.doesNotMatch(alternative.code.single, /isLeader|isFirstBuy/);
  } finally {
    await db.close();
  }
});

test("admins can persist one active ruleset and a failed write leaves the selection intact", async (t) => {
  const { app, db } = await setup();
  const headers = { Authorization: "Basic " + Buffer.from("admin:admin-test-password").toString("base64") };
  const action = { "X-Outsiders-Action": "activate-ruleset" };
  const alternative = "2026-12-06-officer-or-breadth";
  const activate = (id: string, requestHeaders: Record<string, string>) => app.request("/api/admin/rules/active", {
    method: "PUT",
    headers: { ...requestHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ ruleset_id: id }),
  });
  const readActive = async () => {
    const response = await app.request("/api/admin/rules", { headers });
    const catalog = await response.json() as { active: string };
    return catalog.active;
  };

  try {
    assert.equal((await activate(alternative, action)).status, 401);
    assert.equal((await activate(alternative, headers)).status, 400);
    assert.equal((await activate("unknown", { ...headers, ...action })).status, 400);
    assert.equal(await db.getAppState(ACTIVE_RULESET_STATE_KEY), null);
    assert.equal(await readActive(), DEFAULT_RULESET);

    const activated = await activate(alternative, { ...headers, ...action });
    assert.equal(activated.status, 200);
    assert.deepEqual(await activated.json(), { active: alternative });
    assert.equal(await readActive(), alternative);
    assert.equal(await db.getAppState(ACTIVE_RULESET_STATE_KEY), alternative);

    const write = t.mock.method(db, "setAppState", () => { throw new Error("test write failure"); });
    assert.equal((await activate(DEFAULT_RULESET, { ...headers, ...action })).status, 500);
    assert.equal(await readActive(), alternative);
    assert.equal(await db.getAppState(ACTIVE_RULESET_STATE_KEY), alternative);
    write.mock.restore();

    assert.equal((await activate(DEFAULT_RULESET, { ...headers, ...action })).status, 200);
    assert.equal(await readActive(), DEFAULT_RULESET);
    assert.equal(await db.getAppState(ACTIVE_RULESET_STATE_KEY), DEFAULT_RULESET);
  } finally {
    await db.close();
  }
});

test("Telegram webhook requires its secret and dispatches updates", async () => {
  const { app, db, updates } = await setup();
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
    await db.close();
  }
});

test("GET /healthz exposes the jobs snapshot", async () => {
  const { app, db } = await setup();
  try {
    const response = await app.request("/healthz");
    assert.equal(response.status, 200);
    const body = (await response.json()) as { jobs: { running: string | null } };
    assert.equal(body.jobs.running, null);
  } finally {
    await db.close();
  }
});
