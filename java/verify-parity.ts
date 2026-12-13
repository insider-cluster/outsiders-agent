import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { evaluationWindow } from "../scripts/eval-schedule.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import { createLlm } from "../src/agent/llm.ts";
import { SignalBus } from "../src/bus.ts";
import { loadConfig } from "../src/config.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { PostgresDb } from "../src/db-pg.ts";
import { SecClient } from "../src/edgar/client.ts";
import { parseForm4 } from "../src/edgar/form4.ts";
import { compareRulesets, summarizeComparisonReturns } from "../src/eval/compare-rulesets.ts";
import { evaluateSignal, loadEvaluationBenchmark, syntheticSeries } from "../src/eval/returns.ts";
import { createLogger } from "../src/logger.ts";
import { demoDataset } from "../src/mock/seed.ts";
import { DEFAULT_RULESET } from "../src/rules/registry.ts";
import type { Purchase } from "../src/rules/types.ts";
import { createApp } from "../src/server.ts";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to a disposable PostgreSQL database");
const logger = createLogger("error");
const schema = `outsiders_java_${randomUUID().replaceAll("-", "")}`;
const db = await PostgresDb.open(databaseUrl, logger, { schema, temporary: true });
const from = "2026-11-21";
const to = "2026-11-23";
const through = "2027-03-01";
const java = promisify(execFile);
const jar = "java/target/outsiders-agent-0.1.0-SNAPSHOT.jar";

// Load test classes alongside the packaged dependencies, outside the server entry point.
function fixture(args: string[], env = process.env) {
  return java("java", ["-Dloader.path=test-classes", "-Dloader.main=org.outsiders.parity.ParityFixtures",
    "-cp", basename(jar), "org.springframework.boot.loader.launch.PropertiesLauncher", ...args],
  { cwd: dirname(jar), timeout: 45_000, env });
}

const prices = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://prices.test");
  const ticker = url.pathname.split("/").at(-1) ?? "";
  const bars = syntheticSeries(ticker, "2026-11-19");
  const body = JSON.stringify({ chart: { result: [{
    timestamp: bars.map(({ date }) => Date.parse(date) / 1000),
    indicators: { adjclose: [{ adjclose: bars.map(({ close }) => close) }] },
  }] } });
  response.writeHead(200, { "Content-Type": "application/json" }).end(body);
});

try {
  const dataset = demoDataset(new Date("2026-11-24T15:00:00Z"));
  const direct: Purchase = {
    ...dataset.all[0]!,
    ownership: { type: "D", nature: "", security: "Common Stock" },
  };
  const mirror: Purchase = {
    ...direct,
    accession: "0001-26-0000019",
    filed: from,
    ownerCik: "0007654329",
    ownerName: "Related Holdings",
    ownership: { type: "I", nature: `Through ${direct.ownerName}`, security: "Common Stock" },
  };
  await db.insertPurchases([direct, ...dataset.all.slice(1), mirror]);

  await new Promise<void>((resolve) => prices.listen(0, "127.0.0.1", resolve));
  const address = prices.address();
  assert(address && typeof address === "object");
  const priceApiUrl = `http://127.0.0.1:${address.port}`;
  const url = new URL(databaseUrl);
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  url.username = "";
  url.password = "";
  const jdbcUrl = `jdbc:postgresql:${url.href.slice(url.href.indexOf("//"))}`;
  const environment = {
    ...process.env,
    OUTSIDERS_SCHEMA: schema,
    SPRING_DATASOURCE_URL: jdbcUrl,
    SPRING_DATASOURCE_USERNAME: username,
    SPRING_DATASOURCE_PASSWORD: password,
    PRICE_API_URL: priceApiUrl,
    AGENT_FEEDBACK_MIN_SAMPLES: "1",
    AGENT_LEARNING_RATE: "0.05",
    AGENT_WEIGHT_MIN: "0.5",
    AGENT_WEIGHT_MAX: "2",
    AGENT_FEEDBACK_HORIZON: "20",
  };

  for (const returnThrough of [undefined, through]) {
    const now = returnThrough ? new Date(`${returnThrough}T23:59:59.999Z`) : undefined;
    const benchmark = now ? await loadEvaluationBenchmark(from, now, { priceApiUrl }) : undefined;
    const expected = await compareRulesets(db, {
      from,
      to,
      rulesetIds: [DEFAULT_RULESET, "2026-12-06-officer-or-breadth"],
      returns: now ? (event) => evaluateSignal(event, { mockMode: false, logger, priceApiUrl, now, benchmark }) : undefined,
    });

    assert.equal(expected.purchases, 4);
    assert.deepEqual(expected.results.map(({ signals }) => signals.map(({ kind }) => kind)),
      [["cluster_usa", "single_usa"], ["cluster_usa"]]);
    assert(expected.results.every(({ signals }) =>
      signals.every(({ members }) => !members.some(({ ownerName }) => ownerName === mirror.ownerName))));
    if (now) assert(expected.results.every(({ returns }) => returns.length > 0));

    const { stdout } = await fixture(["comparison", from, to, ...(returnThrough ? [returnThrough] : [])], environment);
    if (now) {
      const run = expected.results[0]!;
      for (const signal of run.signals) {
        await db.insertSignal(signal, true, signal.kind === "cluster_usa" ? "alert" : "watchlist");
      }
      const { event_id: eventId, ticker, sec_url: secUrl } = run.signals[0]!;
      await db.recordDelivery({ eventId, channel: "telegram", chunkIndex: 0, status: "mock" });
      await db.upsertEvals(run.returns);
      await db.insertDecision({
        eventId, stage: "final", action: "rejected", priority: "LOW", confidence: 35,
        rationale: "Internal rationale", model: "mock", promptVersion: "test", fallback: true,
        inputSummary: { ticker, sec_url: secUrl }, output: {},
      });
      await verifyPublicApi(environment, eventId, ticker);
    }
    assert.deepEqual(JSON.parse(stdout), {
      ...expected,
      return_through: returnThrough ?? null,
      results: expected.results.map((run) => ({
        ...run,
        coverage: run.signals.length,
        horizons: summarizeComparisonReturns(run.returns),
      })),
    });
  }
  console.log("Java and TypeScript match on the same PostgreSQL rows with and without return evaluation.");
} finally {
  prices.close();
  await db.close();
}

const accession = "0001-26-000001";
const scratch = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "outsiders-form4-"));
try {
  const purchase = await readFile("test/fixtures/purchase.xml", "utf8");
  const submission = join(scratch, "submission.txt");
  const malformed = join(scratch, "malformed.xml");
  await writeFile(submission, `<SEC-DOCUMENT>\n<XML>\n${purchase}\n</XML>\n</SEC-DOCUMENT>`);
  await writeFile(malformed, "<ownershipDocument><issuer></ownershipDocument>");
  await Promise.all([
    ...["purchase.xml", "sale.xml", "multi-signer.xml", "option-grant.xml"].map((name) => `test/fixtures/${name}`),
    submission,
  ].map(async (path) => {
    const xml = await readFile(path, "utf8");
    const expected = parseForm4(xml, { accession, filed: from, requireDocument: true });
    const { stdout } = await fixture(["filing", resolve(path), accession, from]);
    assert.deepEqual(JSON.parse(stdout), expected, path);
  }));
  await assert.rejects(fixture(["filing", resolve(malformed), accession, from]), /Invalid Form 4 document/);
  console.log("Java and TypeScript Form 4 parsers match on the EDGAR fixtures and wrapped submission.");
} finally {
  await rm(scratch, { recursive: true });
}

await verifyEdgar();
await Promise.all([
  "2026-11-26T23:45:00Z", "2026-11-27T20:30:00Z", "2026-11-30T23:25:00Z",
  "2027-06-23T23:20:00Z", "2027-06-24T03:25:00Z",
].map(async (date) => {
  const { stdout } = await fixture(["window", date]);
  assert.deepEqual(JSON.parse(stdout), evaluationWindow(new Date(date)), date);
}));
console.log("Java and TypeScript agree on NYSE evaluation windows across holidays, early closes, and daylight time.");

async function verifyEdgar(): Promise<void> {
  const purchase = await readFile("test/fixtures/purchase.xml", "utf8");
  const document = `<SEC-DOCUMENT>\n<XML>\n${purchase}\n</XML>\n</SEC-DOCUMENT>`;
  const day = "2026-11-20";
  const index = [
    "Form Type   Company Name           CIK       Date Filed   File Name", "---------",
    "4           Acme Corporation      1234567   20261120     edgar/data/1234567/0001-26-000001.txt",
    "4/A         Acme Corporation      1234567   20261120     edgar/data/1234567/0001-26-000002.txt",
    "8-K         Acme Corporation      1234567   20261120     edgar/data/1234567/0001-26-000003.txt",
  ].join("\n");
  const userAgent = "Outsiders Parity test@example.com";
  const attempts: number[] = [];
  const server = createServer((request, response) => {
    if (request.headers["user-agent"] !== userAgent) {
      response.writeHead(403).end("Wrong SEC User-Agent");
    } else if (request.url?.endsWith("form.20261120.idx")) {
      response.end(index);
    } else if (request.url?.endsWith("0001-26-000001.txt")) {
      attempts.push(performance.now());
      if (attempts.length === 1) response.writeHead(429, { "Retry-After": "1" }).end();
      else response.end(document);
    } else {
      response.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    }
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;
    const sec = new SecClient({ userAgent, logger, fetchImpl: (input, init) => {
      const path = new URL(String(input)).pathname;
      return fetch(new URL(path, base), init);
    } });
    const expected = await sec.captureDay(new Date(`${day}T00:00:00Z`), 10);
    assert.equal(attempts.length, 2);
    attempts.length = 0;
    const { stdout } = await fixture(["capture", day], {
      ...process.env, SEC_ARCHIVES_URL: `${base}/Archives/`, SEC_USER_AGENT: userAgent,
    });
    const actual = JSON.parse(stdout);
    assert.equal(attempts.length, 2);
    assert(attempts[1]! - attempts[0]! >= 950, "EDGAR retry must honor Retry-After");
    assert.deepEqual(actual, {
      ...expected, indexMs: actual.indexMs, documentsMs: actual.documentsMs,
      filings: expected.filings.map((filing) => ({ ...filing, href: filing.href.replace("https://www.sec.gov", base) })),
    });
    console.log("Java and TypeScript capture the same EDGAR index and documents; Java honors Retry-After.");
  } finally {
    server.close();
  }
}

async function verifyPublicApi(env: NodeJS.ProcessEnv, eventId: string, ticker: string): Promise<void> {
  const config = loadConfig({ MOCK_MODE: "true", AGENT_FEEDBACK_MIN_SAMPLES: "1" });
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({ config, db, bus, connectors, llm, logger, edgar: null });
  const app = createApp({ config, db, bus, connectors, llm, loop, logger });
  const process = spawn("java", ["-jar", basename(jar)],
  { cwd: dirname(jar), env: { ...env, SERVER_ADDRESS: "127.0.0.1", SERVER_PORT: "0", LOG_LEVEL: "INFO",
    SEC_USER_AGENT: "Outsiders Test test@example.com", SCHEDULER_ENABLED: "false",
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_GATEWAY_URL: "" }, stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(process, "close");
  let diagnostics = "";
  try {
    const port = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(diagnostics || "Java HTTP server did not start")), 30_000);
      process.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        diagnostics += chunk;
        const match = /Tomcat started on port (\d+)/.exec(diagnostics);
        if (match?.[1]) {
          clearTimeout(timeout);
          resolve(match[1]);
        }
      });
      void closed.then(() => {
        clearTimeout(timeout);
        reject(new Error(diagnostics || "Java HTTP server exited"));
      }, reject);
    });
    // Tomcat starts before Liquibase and the agent's startup runner finish.
    const deadline = Date.now() + 30_000;
    while (!(await fetch(`http://127.0.0.1:${port}/healthz`)).ok) {
      if (Date.now() >= deadline) throw new Error(`Agent did not become ready\n${diagnostics}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const paths = [
      "/api/signals", `/api/signals?ticker=${ticker.toLowerCase()}&kind=cluster_usa&limit=1`,
      `/api/signals/${eventId}`, "/api/signals/00000000000000000000000000000000", "/api/signals/invalid",
      "/api/evaluations?limit=2", "/api/decisions?stage=final&action=rejected",
      "/api/decisions?stage=invalid", "/api/weights",
    ];
    for (const path of paths) {
      const expected = await app.request(path);
      const actual = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.equal(actual.status, expected.status, `${path}\n${diagnostics}`);
      const expectedBody = await expected.json() as Record<string, unknown>;
      const actualBody = await actual.json() as Record<string, unknown>;
      if ("generated_at" in expectedBody) {
        assert.match(String(actualBody.generated_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        delete expectedBody.generated_at;
        delete actualBody.generated_at;
      }
      assert.deepEqual(actualBody, expectedBody, path);
    }
    console.log("Java and TypeScript public JSON routes match on the same PostgreSQL rows.");
  } finally {
    process.kill();
    await closed;
  }
}
