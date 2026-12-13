import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { PostgresDb } from "../src/db-pg.ts";
import { createLogger } from "../src/logger.ts";
import { demoDataset } from "../src/mock/seed.ts";
import { purchaseStorageId } from "../src/db-purchase-id.ts";
import { makeSignal } from "../test/helpers.ts";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a disposable PostgreSQL database");
const jar = "java/target/outsiders-agent-0.1.0-SNAPSHOT.jar";
const key = randomUUID().replaceAll("-", "");
const schema = `outsiders_java_live_${key}`;
const freshSchema = `outsiders_java_fresh_${key}`;
const logger = createLogger("error");
const db = await PostgresDb.open(url, logger, { schema, temporary: true });
const pool = new pg.Pool({ connectionString: url, ssl: true });
const admin = { Authorization: `Basic ${Buffer.from("admin:local-java-admin").toString("base64")}` };
const cron = { Authorization: "Bearer local-java-poll" };
const json = { "Content-Type": "application/json" };
const legacy = makeSignal({ event_id: "8a776655443322118a77665544332211", ticker: "LEGACY" });
const historicalDay = "2026-11-20";
const historicalAccession = "0001-26-000129";
const liveFixture = demoDataset(new Date("2026-12-02T15:00:00.000Z"));
const staged = liveFixture.latestCluster;
const sent: string[] = [];
const modelTasks: string[] = [];
const commandReplies: string[] = [];
const spriteTasks: string[] = [];
let upserts = 0;
let stagedRequests = 0;
let attempts = 0;
let allowSecond = false;
let allowHistorical = false;
const sourceXml = await readFile("test/fixtures/purchase.xml", "utf8");
const scratch = await mkdtemp(join(tmpdir(), "oa-java-"));
const spriteSocket = join(scratch, "task.sock");
type Capture = { state: string; days: { document_errors: number; purchases: number }[] };
type Health = { db: { signals: number; purchases: number; evals: number };
  jobs: { running: string | null; last_run_id: string; last_error: string | null } };

const providers = createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://stub.invalid").pathname;
  if (path === "/atom") {
    response.end(`<feed><entry><id>accession-number=${staged.accession}</id><category term="4"/><link href="/edgar/data/1234567/a"/>
      <summary>&lt;b&gt;Filed:&lt;/b&gt; ${staged.filed}</summary></entry></feed>`);
  } else if (path.endsWith("form.20261120.idx")) {
    response.end("header\n---------\n" +
      `4/A         Acme   1234567   20261120   edgar/data/1234567/${historicalAccession}.txt`);
  } else if (path.includes(staged.accession)) {
    stagedRequests++;
    response.writeHead(500).end();
  } else if (path.includes(historicalAccession)) {
    attempts++;
    if (!allowHistorical) response.writeHead(404).end();
    else response.end(sourceXml);
  } else if (path === "/telegram/sendMessage") {
    const body = JSON.parse(await readBody(request));
    sent.push(String(body.text));
    if (body.text === "second chunk" && !allowSecond) response.writeHead(500).end();
    else response.writeHead(200, json).end(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
  } else if (path === "/botfixture/sendMessage") {
    const body = JSON.parse(await readBody(request));
    commandReplies.push(String(body.text));
    response.writeHead(200, json).end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  } else if (["/botfixture/setMyCommands", "/botfixture/setWebhook"].includes(path)) {
    response.writeHead(200, json).end(JSON.stringify({ ok: true, result: true }));
  } else if (path === "/exa/exa-fixture/search") {
    response.writeHead(200, json).end(JSON.stringify({
      results: [{ title: "ACMR earnings report", url: "https://example.com/earnings", publishedDate: "2026-12-01" }],
    }));
  } else if (path === "/pinecone/pc-fixture/indexes/signals/query") {
    const body = JSON.parse(await readBody(request));
    assert.equal(body.vector.length, 64);
    response.writeHead(200, json).end(JSON.stringify({
      matches: [{ id: legacy.event_id, score: 0.8, metadata: { ticker: "LEGACY", score: 80 } }],
    }));
  } else if (path === "/pinecone/pc-fixture/indexes/signals/vectors/upsert") {
    upserts++;
    response.writeHead(200, json).end(JSON.stringify({ upsertedCount: 1 }));
  } else if (path === "/llm/chat/completions") {
    const body = JSON.parse(await readBody(request));
    const task = /\[TASK:([A-Z_]+)\]/.exec(body.messages[0].content)?.[1] ?? "";
    const facts = JSON.parse(body.messages[1].content);
    modelTasks.push(task);
    let content: unknown;
    if (task === "TRIAGE") {
      content = { selected: facts.candidates.map((row: { candidate_id: string }) =>
        ({ candidate_id: row.candidate_id, expected_value: 99, reason: "Review the reported purchases." })), rejected: [] };
    } else if (task === "DECISION") {
      content = { action: "alert", priority: "HIGH", confidence: 99, rationale: "The filing shows a qualifying cluster." };
    } else if (task === "QUERIES") {
      content = { queries: ["ACMR Form 4"] };
    } else if (task === "NEWS") {
      content = { selected: [{ index: 0, relevance: 90, reason: "The title names the issuer." }] };
    } else {
      content = "The number of reported purchases meets the cluster rule.";
    }
    response.writeHead(200, json).end(JSON.stringify({
      choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
    }));
  } else {
    response.writeHead(404).end();
  }
});
const sprite = createServer((request, response) => {
  spriteTasks.push(`${request.method} ${request.url}`);
  response.writeHead(200, json).end("{}");
});

try {
  await new Promise<void>((resolve, reject) => {
    providers.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) => {
    sprite.once("error", reject).listen(spriteSocket, resolve);
  });
  const address = providers.address();
  assert(address && typeof address === "object");
  const stub = `http://127.0.0.1:${address.port}`;
  await db.insertPurchases(liveFixture.all.slice(0, 2));
  await db.queueLiveFilings([{ accession: staged.accession, cik: staged.issuerCik, filed: staged.filed, form: "4" }]);
  await db.stageLiveFiling(staged.accession, [staged]);
  await db.insertSignal(legacy);
  await pool.query(`INSERT INTO ${schema}.delivery_outbox(event_id, send, chunks) VALUES ($1, true, $2::jsonb)`,
    [legacy.event_id, JSON.stringify(["first chunk", "second chunk"])]);

  const env = {
    ...process.env, DATABASE_URL: url, SPRING_DATASOURCE_URL: "", OUTSIDERS_SCHEMA: schema,
    SEC_USER_AGENT: "Outsiders Test test@example.com", SEC_ATOM_URL: `${stub}/atom`,
    SEC_ARCHIVES_URL: `${stub}/Archives/`, SCHEDULER_ENABLED: "false", PRICE_ENRICH_ENABLED: "false",
    POLL_SECRET: "local-java-poll", ADMIN_USER: "admin", ADMIN_PASSWORD: "local-java-admin",
    TELEGRAM_GATEWAY_URL: `${stub}/telegram`, TELEGRAM_CHAT_ID: "123", TELEGRAM_BOT_TOKEN: "fixture",
    TELEGRAM_API_BASE_URL: stub, TELEGRAM_WEBHOOK_SECRET: "local-webhook", TELEGRAM_WEBHOOK_URL: "https://example.com/telegram/webhook",
    LLM_BASE_URL: `${stub}/llm`, LLM_PROVIDER: "openai", LLM_API_KEY: "",
    SPRITES_GATEWAY_URL: stub, EXA_CONNECTION_ID: "exa-fixture", EXA_API_KEY: "",
    PINECONE_CONNECTION_ID: "pc-fixture", PINECONE_INDEX: "signals", PINECONE_API_KEY: "", SPRITE_TASK_SOCKET: spriteSocket,
  };
  const first = await serve(env);
  try {
    assert.equal((await first.request("/")).status, 200);
    const probe = await first.request("/actuator/health").then(r => r.json() as Promise<{ status: string }>);
    assert.equal(probe.status, "UP");
    assert(!("components" in probe));
    assert.equal((await first.request("/actuator/env")).status, 404);
    assert.equal((await first.request("/api/signals?limit=1.5")).status, 400);
    assert.equal((await first.request("/api/admin/overview")).status, 401);
    for (const authorization of ["Basic !!!", "Basic " + Buffer.from("admin:wrong").toString("base64"), cron.Authorization]) {
      const response = await first.request("/admin/info", { headers: { Authorization: authorization } });
      assert.equal(response.status, 401);
    }
    assert.equal((await first.request("/admin/info", { headers: admin })).status, 200);
    assert.equal((await first.request("/api/admin/capture/cancel", { method: "POST", headers: admin }, false)).status, 403);
    assert.equal((await first.request("/api/poll", { method: "POST" })).status, 401);
    assert.equal((await first.request("/api/eval", { method: "POST", headers: admin })).status, 401);
    assert.equal((await first.request("/api/feedback/apply", { method: "POST", headers: { ...cron, ...json },
      body: JSON.stringify({ horizon: 13 }) })).status, 400);
    assert.equal((await first.request("/telegram/webhook", { method: "POST" })).status, 401);
    const webhook = await first.request("/telegram/webhook", { method: "POST",
      headers: { ...json, "X-Telegram-Bot-Api-Secret-Token": "local-webhook" },
      body: JSON.stringify({ message: { text: "/ping", message_id: 9, chat: { id: 123, type: "private" } } }) });
    assert.equal(webhook.status, 200);
    await until(async () => commandReplies[0]?.includes("Pong") ? true : null);
    await poll(first.request);
    assert.deepEqual(sent.slice(0, 2), ["first chunk", "second chunk"]);
    assert.equal(sent.filter((chunk) => chunk.includes("BUYING CLUSTER")).length, 1);
    assert(sent.some((chunk) => chunk.includes("ACMR earnings report") && chunk.includes("Already seen")));
    assert.equal(upserts, 1);
    assert(spriteTasks.includes("POST /v1/tasks") && spriteTasks.includes("DELETE /v1/tasks/outsiders-agent-job"));
    assert.equal(stagedRequests, 0);
    assert.equal(await db.hasSeenFiling(staged.accession), true);
    const rows = await pool.query(`SELECT id FROM ${schema}.purchases WHERE accession=$1`, [staged.accession]);
    assert.deepEqual(rows.rows, [{ id: purchaseStorageId(staged) }]);
    assert(modelTasks.includes("TRIAGE") && modelTasks.includes("DECISION"));
    assert.equal((await db.listSignals()).length, 2);
    await checkAdmin(first.request);
    const catalog = await first.request("/api/admin/rules", { headers: admin })
      .then((r) => r.json() as Promise<{ rulesets: { id: string }[] }>);
    const ids = catalog.rulesets.map((rule) => rule.id);
    for (const suffix of ["executive-purchases", "ceo-cfo-large-buy", "filing-speed-signal", "skin-in-the-game"]) {
      assert(ids.includes(`2026-12-07-${suffix}`));
    }
    const comparison = await first.request("/api/admin/rules/comparison", {
      method: "POST", headers: { ...admin, ...json, "X-Outsiders-Action": "compare-rulesets" },
      body: JSON.stringify({ from: historicalDay, to: historicalDay,
        rulesets: ids }),
    });
    assert.equal(comparison.status, 200, await comparison.clone().text());
    const report = await comparison.json() as { results: unknown[]; price_errors: boolean };
    assert.equal(report.results.length, ids.length);
    assert.equal(report.price_errors, false);

    const capture = await first.request("/api/admin/capture", {
      method: "POST", headers: { ...admin, ...json }, body: JSON.stringify({ mode: "download", from: historicalDay, to: historicalDay }),
    });
    assert.equal(capture.status, 202, await capture.text());
    const completed = await until(async () => {
      const state = await first.request("/api/admin/capture", { headers: admin }).then((r) => r.json() as Promise<Capture>);
      return state.state === "running" ? null : state;
    });
    assert.equal(completed.state, "completed");
    assert.equal(completed.days[0]?.document_errors, 1);
    assert.equal(attempts, 1);
  } finally {
    await first.close();
  }

  allowSecond = true;
  allowHistorical = true;
  await pool.query(`UPDATE ${schema}.delivery_outbox SET next_attempt_at=now() WHERE event_id=$1`, [legacy.event_id]);
  const second = await serve(env);
  try {
    const restored = await second.request("/healthz").then(r => r.json() as Promise<Health>);
    assert(restored.jobs.last_run_id, "Restart should restore the previous run ID");
    assert.equal(restored.jobs.running, null);
    await poll(second.request);
    assert.equal(sent.filter((chunk) => chunk === "first chunk").length, 1);
    assert.equal(sent.filter((chunk) => chunk === "second chunk").length, 2);
    assert.equal(sent.filter((chunk) => chunk.includes("BUYING CLUSTER")).length, 1);
    assert.deepEqual(await db.deliveredChunks(legacy.event_id), [0, 1]);
    assert.equal(stagedRequests, 0);
    const retried = await second.request("/api/admin/capture/retry", { method: "POST", headers: admin });
    assert.equal(retried.status, 202, await retried.text());
    const completed = await until(async () => {
      const state = await second.request("/api/admin/capture", { headers: admin }).then((r) => r.json() as Promise<Capture>);
      return state.state === "running" ? null : state;
    });
    assert.equal(completed.state, "completed");
    assert.equal(completed.days[0]?.document_errors, 0);
    assert.equal(completed.days[0]?.purchases, 1);
    assert.equal(attempts, 2);
    console.log("Live Java runtime consumed staged TypeScript filings, published once, resumed the Telegram outbox after restart and retried a historical filing.");
  } finally {
    await second.close();
  }

  const fresh = await serve({ ...env, OUTSIDERS_SCHEMA: freshSchema, TELEGRAM_BOT_TOKEN: "" });
  try {
    const changelog = await pool.query(`SELECT count(*) AS c FROM ${freshSchema}.databasechangelog`);
    assert(Number(changelog.rows[0].c) >= 1);
    const versions = await pool.query(`SELECT array_agg(version ORDER BY version) AS v FROM ${freshSchema}.schema_migrations`);
    assert.deepEqual(versions.rows[0].v, [1, 2, 3, 4, 5, 6]);
    const health = await fresh.request("/healthz").then((r) => r.json() as Promise<Health>);
    assert.equal(health.db.signals, 0);
    assert.equal(health.db.purchases, 0);
    assert.equal(health.db.evals, 0);
    const weights = await pool.query(`SELECT code FROM ${freshSchema}.weights WHERE value=1 AND samples=0`);
    assert.equal(weights.rowCount, 7);
    await checkAdmin(fresh.request);
    const feedback = await fresh.request("/api/feedback/apply", { method: "POST", headers: cron })
      .then((r) => r.json() as Promise<{ applied: number }>);
    assert.equal(feedback.applied, 0);
    console.log("Java initialized an empty PostgreSQL schema without generating fixture data.");
  } finally {
    await fresh.close();
  }
} finally {
  providers.closeAllConnections();
  providers.close();
  sprite.closeAllConnections();
  sprite.close();
  await pool.query(`DROP SCHEMA IF EXISTS ${freshSchema} CASCADE`);
  await pool.end();
  await db.close();
  await rm(scratch, { recursive: true, force: true });
}

async function readBody(request: import("node:http").IncomingMessage) {
  const parts: Buffer[] = [];
  for await (const chunk of request) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts).toString();
}

async function until<T>(inspect: () => Promise<T | null>, timeout = 25_000): Promise<T> {
  const expires = Date.now() + timeout;
  while (Date.now() < expires) {
    const result = await inspect();
    if (result !== null) return result;
    await delay(100);
  }
  throw new Error("Java runtime did not reach the expected state");
}

async function serve(env: NodeJS.ProcessEnv) {
  // Keep the developer's .env out of the integration test.
  const native = process.env.TEST_NATIVE_BINARY;
  const runtime = spawn(native ? resolve(native) : "java", native ? [] : ["-jar", basename(jar)], {
    cwd: dirname(jar), env: { ...env, SERVER_ADDRESS: "127.0.0.1", SERVER_PORT: "0", LOG_LEVEL: "INFO" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = once(runtime, "close");
  let logs = "";
  runtime.stderr.setEncoding("utf8").on("data", (chunk: string) => { logs += chunk; });
  async function close() {
    if (runtime.exitCode === null && runtime.signalCode === null) {
      runtime.kill();
    }
    const force = setTimeout(() => runtime.kill("SIGKILL"), 40_000).unref();
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  }
  try {
    const port = await until(async () => {
      if (runtime.exitCode !== null) throw new Error(logs);
      return /Tomcat started on port (\d+)/.exec(logs)?.[1] ?? null;
    }, 60_000);
    const request = async (path: string, options?: RequestInit, csrf = true) => {
      const base = `http://127.0.0.1:${port}`;
      const headers = new Headers(options?.headers);
      if (csrf && path.startsWith("/api/admin/") && ["POST", "PUT"].includes(options?.method ?? "")) {
        const page = await fetch(`${base}/admin/info`, { headers: admin });
        await page.body?.cancel();
        const cookie = page.headers.getSetCookie().find(value => value.startsWith("XSRF-TOKEN="))?.split(";")[0];
        assert(cookie);
        headers.set("Cookie", cookie);
        headers.set("X-XSRF-TOKEN", cookie.slice(11));
      }
      return fetch(`${base}${path}`, { signal: AbortSignal.timeout(10_000), ...options, headers });
    };
    await until(async () => (await request("/healthz")).ok ? true : null);
    return { request, close };
  } catch (error) {
    await close();
    throw new Error(logs, { cause: error });
  }
}

type Send = Awaited<ReturnType<typeof serve>>["request"];

async function poll(request: Send) {
  const poll = await request("/api/poll", { method: "POST", headers: cron });
  assert.equal(poll.status, 202, await poll.clone().text());
  const run = (await poll.json() as { run_id: string }).run_id;
  await until(async () => {
    const health = await request("/healthz").then((r) => r.json() as Promise<Health>);
    if (health.jobs.running || health.jobs.last_run_id !== run) return null;
    assert.equal(health.jobs.last_error, null);
    return true;
  });
}

async function checkAdmin(request: Send) {
  for (const path of ["/overview", "/purchases?q=acme", "/candidates?q=ACMR",
    "/messages?q=Acme", "/rules", "/evaluations", "/evaluations/report?horizon=20", "/capture"]) {
    const response = await request(`/api/admin${path}`, { headers: admin });
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  }
}
