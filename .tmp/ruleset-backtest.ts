import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, readdir, unlink, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import pg from "pg";
import { isIndirectReportOf, ownerKeyOf, secUrlOf, singleEventId } from "../src/rules/cluster.ts";
import { HORIZONS, BENCHMARK, type Horizon } from "../src/eval/returns.ts";
import { change1mFromBars } from "../src/market/prices.ts";
import type { CorrelationState, Purchase, SignalEvent } from "../src/rules/types.ts";

const directory = fileURLToPath(new URL(".", import.meta.url));
const filingPath = join(directory, "ruleset-filings.json.gz");
const pricePath = join(directory, "ruleset-prices.json.gz");
const resultPath = join(directory, "ruleset-results.json");
const FIRST_FILING = "2026-01-02";
const FIRST_ENTRY_COHORT = "2026-02-01";
const SPLIT = "2026-07-01";
const AS_OF = "2026-12-04";
const PRICE_START = "2026-01-02";
const PRIMARY: Horizon = 40;
const MIN_TRAIN_TRADES = 30;
const DEFAULT = "2026-12-04-min-cluster-size";
const OFFICER = "2026-12-06-officer-or-breadth";
const DROP = `${OFFICER}-prior-drop`;
const variants = [
  { id: `${OFFICER}-4d`, before: "clusterDays: 5,", after: "clusterDays: 4," },
  { id: `${OFFICER}-6d`, before: "clusterDays: 5,", after: "clusterDays: 6," },
  { id: `${OFFICER}-jump20`, before: "stakeJumpPct: 25,", after: "stakeJumpPct: 20," },
  { id: `${OFFICER}-jump30`, before: "stakeJumpPct: 25,", after: "stakeJumpPct: 30," },
];
const SEC_ACCESSION = /^\d{10}-\d{2}-\d{6}$/;

interface FilingSnapshot {
  extractedAt: string;
  purchaseRows: number;
  sourceCoverage: unknown;
  purchases: Purchase[];
}

export interface Bar { date: string; close: number }
interface PriceSeries { bars: Bar[]; status: string; host: string }
export interface PriceSnapshot { fetchedAt: string; prices: Record<string, PriceSeries> }
export interface Trade {
  issuer: string;
  ticker: string;
  kind: SignalEvent["kind"];
  firstBuyOnly: boolean;
  filed: string;
  entry: string;
  exit: string;
  entryIndex: number;
  stock: number;
  spy: number;
  excess: number;
}
export type Engine = typeof import("../src/rules/cluster.ts");

export async function readGzip<T>(path: string): Promise<T> {
  return JSON.parse(gunzipSync(await readFile(path)).toString("utf8")) as T;
}

export async function writeGzip(path: string, data: unknown) {
  await writeFile(path, gzipSync(JSON.stringify(data), { level: 9 }));
}

async function snapshotFilings(): Promise<FilingSnapshot> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required with --snapshot-filings");
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }, // matches db-pg.ts
    application_name: "outsiders-ruleset-readonly-analysis",
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const parameters = [FIRST_FILING, AS_OF];
    const { rows } = await client.query<Purchase>(`
      SELECT accession, filed, issuer_cik AS "issuerCik", issuer_name AS "issuerName",
        ticker, owner_cik AS "ownerCik", owner_name AS "ownerName", role,
        officer_title AS "officerTitle", is_director = 1 AS "isDirector",
        is_officer = 1 AS "isOfficer", is_ten_percent = 1 AS "isTenPercent",
        trade_date AS "tradeDate", code, shares, price, acquired_disposed AS "acquiredDisposed",
        shares_after AS "sharesAfter", ownership_json AS ownership, plan_10b5_1 = 1 AS "plan10b5_1",
        market, value, stake_change_pct AS "stakeChangePct"
      FROM outsiders_agent.purchases
      WHERE filed BETWEEN $1 AND $2 AND code = 'P'
      ORDER BY filed, accession, trade_date, id
    `, parameters);
    const { rows: coverage } = await client.query(`
      SELECT left(day, 7) AS month, count(DISTINCT day)::int AS days, count(*)::int AS records,
        count(*) FILTER (WHERE error IS NOT NULL)::int AS errors
      FROM outsiders_agent.filing_downloads WHERE day BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1
    `, parameters);
    await client.query("ROLLBACK");
    const snapshot = {
      extractedAt: new Date().toISOString(), purchaseRows: rows.length, sourceCoverage: coverage,
      purchases: rows.map((row) => {
        if (!row.ownership) delete row.ownership;
        return row;
      }),
    };
    await writeGzip(filingPath, snapshot);
    return snapshot;
  } finally {
    await client.end();
  }
}

export function validDate(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}

function prepareFilings(snapshot: FilingSnapshot) {
  const exclusions: Record<string, number> = {};
  const rows = snapshot.purchases.filter((row) => {
    let reason: string | undefined;
    if (!SEC_ACCESSION.test(row.accession) || !row.issuerCik || (row.market || "US").toUpperCase() !== "US") {
      reason = "invalid-identity-or-market";
    } else if (!validDate(row.filed) || !validDate(row.tradeDate)) {
      reason = "invalid-filing-or-trade-date";
    } else if (row.tradeDate > row.filed) {
      reason = "trade-after-filing";
    }
    if (!reason) return true;
    exclusions[reason] = (exclusions[reason] ?? 0) + 1;
    return false;
  });
  return { rows, exclusions };
}

export function replay(purchases: readonly Purchase[], engine: Engine, id: string, start = FIRST_ENTRY_COHORT): SignalEvent[] {
  const history = new Map<string, Purchase[]>();
  const state = new Map<string, CorrelationState>();
  const seen = new Map<string, SignalEvent>();
  const events: SignalEvent[] = [];

  for (let offset = 0; offset < purchases.length;) {
    const day = purchases[offset]!.filed;
    const now = new Date(`${day}T23:59:59Z`);
    let end = offset + 1;
    while (purchases[end]?.filed === day) end += 1;
    const batch = purchases.slice(offset, end);
    offset = end;
    // With date-only filings, process the entire SEC day before any next-session entry.
    for (const row of batch) {
      const previous = history.get(row.issuerCik);
      if (previous) previous.push(row);
      else history.set(row.issuerCik, [row]);
    }
    for (const row of batch) {
      const issuerHistory = history.get(row.issuerCik)!;
      const context = { now, state: state.get(`cluster:cik:${row.issuerCik.trim()}`) };
      let decision = engine.evaluatePurchase(row, issuerHistory, id, context);
      if (decision?.event.kind === "single_usa" && state.has(decision.stateKey)) {
        decision = engine.evaluatePurchase(row, issuerHistory, id, {
          ...context, state: state.get(decision.stateKey),
        });
      }
      if (!decision || seen.has(decision.event.event_id)) continue;
      if (decision.event.kind === "single_usa" && row.ownership?.type === "D" &&
        issuerHistory.some((report) => {
          if (!isIndirectReportOf(report, row)) return false;
          const prior = seen.get(singleEventId(decision.event.ticker, ownerKeyOf(report), report.tradeDate));
          return prior?.sec_url === secUrlOf(report) && prior.trigger_value === report.value;
        })) continue;
      const { event, stateKey, count, total, expiresAt } = decision;
      seen.set(event.event_id, event);
      state.set(stateKey, { key: stateKey, lastCount: count, lastTotal: total, lastEventId: event.event_id, expiresAt });
      if (day >= start) events.push(event);
    }
  }
  return events;
}

async function replayAll(purchases: Purchase[]) {
  const engine = await import("../src/rules/cluster.ts");
  const events = new Map([
    [DEFAULT, replay(purchases, engine, DEFAULT)],
    [OFFICER, replay(purchases, engine, OFFICER)],
  ]);
  // The registry is frozen and the rulesets close over module constants. Run the
  // same engine in an isolated copy, changing exactly one literal per variant.
  const scratch = await mkdtemp(join(directory, "ruleset-engine-"));
  const original = fileURLToPath(new URL("../src/rules/", import.meta.url));
  const source = await readFile(join(original, "rulesets", `${OFFICER}.ts`), "utf8");
  try {
    await cp(original, scratch, { recursive: true });
    for (const { id, before, after } of variants) {
      if (source.split(before).length !== 2) throw new Error(`Cannot uniquely patch ${before}`);
      await writeFile(join(scratch, "rulesets", `${id}.ts`), source.replace(before, after));
    }
    const copy = await import(pathToFileURL(join(scratch, "cluster.ts")).href) as Engine;
    for (const { id } of variants) events.set(id, replay(purchases, copy, id));
  } finally {
    for (const name of await readdir(join(scratch, "rulesets"))) await unlink(join(scratch, "rulesets", name));
    await rmdir(join(scratch, "rulesets"));
    for (const name of await readdir(scratch)) await unlink(join(scratch, name));
    await rmdir(scratch);
  }
  return events;
}

export function symbolOf(ticker: string): string {
  const symbol = ticker.trim().toUpperCase().replaceAll(".", "-");
  return symbol !== "N/A" && /^[A-Z0-9^=-]{1,16}$/.test(symbol) ? symbol : "";
}

function isFirstBuyOnly(event: SignalEvent): boolean {
  const codes = event.reason_codes;
  return event.kind === "single_usa" && !!codes?.includes("first_buy_12m") &&
    !codes.includes("top_role") && !codes.includes("stake_jump");
}

class PriceError extends Error {
  readonly status: string;

  constructor(status: string) {
    super(status);
    this.status = status;
  }
}

async function fetchPrice(symbol: string, host: string, priceStart: string, asOf: string): Promise<PriceSeries> {
  const start = Date.parse(priceStart) / 1000;
  const end = (Date.parse(asOf) + 86_400_000) / 1000;
  const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?period1=${start}&period2=${end}&interval=1d&events=history&includeAdjustedClose=true`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; OutsidersAgent/0.1)" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new PriceError(`http-${response.status}`);
  }
  const data = await response.json();
  const chart = data.chart?.result?.[0];
  if (!chart?.timestamp?.length) throw new PriceError("no-bars");
  if (chart.meta?.currency !== "USD") throw new PriceError("non-usd");
  const adjusted = chart.indicators?.adjclose?.[0]?.adjclose;
  if (!Array.isArray(adjusted)) throw new PriceError("no-adjusted-close");
  const bars = new Map<string, Bar>();
  for (const [i, time] of chart.timestamp.entries()) {
    const date = new Date(time * 1000).toISOString().slice(0, 10);
    const close = adjusted[i];
    if (date >= priceStart && date <= asOf && Number.isFinite(close) && close > 0) {
      bars.set(date, { date, close });
    }
  }
  if (bars.size === 0) throw new PriceError("no-adjusted-close");
  return { bars: [...bars.values()].sort((a, b) => a.date.localeCompare(b.date)), status: "ok", host };
}

export async function snapshotPrices(
  symbols: string[], { path = pricePath, priceStart = PRICE_START, asOf = AS_OF } = {},
): Promise<PriceSnapshot> {
  const prices: Record<string, PriceSeries> = {};
  const queue = [...symbols];
  let completed = 0;
  async function worker() {
    for (let symbol = queue.shift(); symbol !== undefined; symbol = queue.shift()) {
      const errors: Array<Pick<PriceSeries, "status" | "host">> = [];
      for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
        let status: string;
        try {
          prices[symbol] = await fetchPrice(symbol, host, priceStart, asOf);
          break;
        } catch (error) {
          status = error instanceof PriceError ? error.status : "request-failed";
        }
        errors.push({ status, host });
        await delay(120);
      }
      const failure = errors.find((error) => !["http-429", "request-failed"].includes(error.status)) ?? errors.at(-1);
      prices[symbol] ??= { bars: [], ...failure! };
      completed += 1;
      if (completed % 100 === 0) console.error(`Prices: ${completed}/${symbols.length}`);
      await delay(120);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const snapshot = {
    fetchedAt: new Date().toISOString(),
    prices: Object.fromEntries(symbols.map((symbol) => [symbol, prices[symbol]!])),
  };
  await writeGzip(path, snapshot);
  return snapshot;
}

export function firstAfter(bars: Bar[], date: string): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid]!.date <= date) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function firstOnOrAfter(bars: Bar[], day: string): number {
  const after = firstAfter(bars, day);
  return bars[after - 1]?.date === day ? after - 1 : after;
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function quantile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  return sorted[lo]! + (index - lo) * (sorted[Math.ceil(index)]! - sorted[lo]!);
}

export function summarize(trades: Trade[]) {
  const excess = trades.map((trade) => trade.excess);
  const issuers = new Set(trades.map((trade) => trade.issuer));
  const leaveOne = [...issuers].flatMap((excluded) => {
    const value = mean(trades.filter((trade) => trade.issuer !== excluded).map((trade) => trade.excess));
    return value === null ? [] : [value];
  });
  const hits = excess.filter((value) => value > 0).length;
  const low = quantile(excess, 0.05);
  const high = quantile(excess, 0.95);
  return {
    n: trades.length, issuers: issuers.size, clusters: trades.filter((trade) => trade.kind === "cluster_usa").length,
    hits, hitRate: excess.length ? hits / excess.length : null,
    stock: mean(trades.map((trade) => trade.stock)), spy: mean(trades.map((trade) => trade.spy)),
    excess: mean(excess), median: quantile(excess, 0.5),
    winsorized5: low === null || high === null ? null :
      mean(excess.map((value) => Math.max(low, Math.min(high, value)))),
    leaveIssuerOut: [quantile(leaveOne, 0), quantile(leaveOne, 1)],
  };
}

function bump(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

export function evaluate(
  events: SignalEvent[], horizon: Horizon, spy: Bar[], prices: PriceSnapshot["prices"],
  closes: Map<string, Map<string, number>>, sameDay = false, split = SPLIT,
) {
  const train: Trade[] = [];
  const test: Trade[] = [];
  const counts = { train: {} as Record<string, number>, test: {} as Record<string, number> };
  const reserved = new Map<string, number>();
  for (const event of events) {
    const filed = event.filing_date!;
    const inSample = filed < split;
    const stats = inSample ? counts.train : counts.test;
    bump(stats, "signals");
    const entryIndex = sameDay ? firstOnOrAfter(spy, filed) : firstAfter(spy, filed);
    const entry = spy[entryIndex];
    const exit = spy[entryIndex + horizon];
    if (!entry || !exit) {
      bump(stats, "immature");
      continue;
    }
    if (inSample && exit.date >= split) {
      bump(stats, "purged-at-split");
      continue;
    }
    if ((reserved.get(event.issuer_cik) ?? -1) >= entryIndex) {
      bump(stats, "same-issuer-overlap");
      continue;
    }
    // Reserve the scheduled position before checking prices; a missing future
    // price cannot retroactively cause another signal to be selected.
    reserved.set(event.issuer_cik, entryIndex + horizon);
    const symbol = symbolOf(event.ticker);
    const series = prices[symbol];
    const entryPrice = closes.get(symbol)?.get(entry.date);
    const exitPrice = closes.get(symbol)?.get(exit.date);
    if (!entryPrice || !exitPrice) {
      const reason = !symbol ? "invalid-symbol" : series?.status !== "ok" ? `price-${series?.status}` :
        !entryPrice ? "missing-entry-close" : "missing-exit-close";
      bump(stats, reason);
      continue;
    }
    const stock = exitPrice / entryPrice - 1;
    const benchmark = exit.close / entry.close - 1;
    (inSample ? train : test).push({
      issuer: event.issuer_cik, ticker: event.ticker, kind: event.kind, firstBuyOnly: isFirstBuyOnly(event), filed,
      entry: entry.date, exit: exit.date, entryIndex, stock, spy: benchmark, excess: stock - benchmark,
    });
    bump(stats, "trades");
  }
  return { counts, train, test };
}

export function blockBootstrap(chosen: Trade[], other: Trade[], first: number, last: number, block: number) {
  const length = last - first + 1;
  if (!chosen.length || !other.length || length < block) return null;
  const sessions = (trades: Trade[]) => {
    const bySession = new Map<number, number[]>();
    for (const trade of trades) {
      const values = bySession.get(trade.entryIndex) ?? [];
      values.push(trade.excess);
      bySession.set(trade.entryIndex, values);
    }
    return bySession;
  };
  const a = sessions(chosen);
  const b = sessions(other);
  const means: number[] = [];
  const spreads: number[] = [];
  let seed = 20261204;
  for (let run = 0; run < 4000; run += 1) {
    const drawA: number[] = [];
    const drawB: number[] = [];
    for (let offset = 0; offset < length; offset += block) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const start = first + Math.floor(seed / 2 ** 32 * (length - block + 1));
      for (let i = 0; i < Math.min(block, length - offset); i += 1) {
        drawA.push(...(a.get(start + i) ?? []));
        drawB.push(...(b.get(start + i) ?? []));
      }
    }
    const avgA = mean(drawA);
    const avgB = mean(drawB);
    if (avgA !== null && avgB !== null) {
      means.push(avgA);
      spreads.push(avgA - avgB);
    }
  }
  return {
    sessions: length, block, draws: means.length,
    selected: [quantile(means, 0.025), quantile(means, 0.975)],
    difference: [quantile(spreads, 0.025), quantile(spreads, 0.975)],
  };
}

if (import.meta.main) await runStudy();

async function runStudy() {
  const args = new Set(process.argv.slice(2));
  for (const arg of args) {
    if (!["--snapshot-filings", "--snapshot-prices", "--replay-only"].includes(arg)) throw new Error(`Unknown argument: ${arg}`);
  }
  const filingSnapshot = args.has("--snapshot-filings") ? await snapshotFilings() : await readGzip<FilingSnapshot>(filingPath);
  const { rows, exclusions } = prepareFilings(filingSnapshot);
  const events = await replayAll(rows);
  const symbols = [...new Set([BENCHMARK, ...Array.from(events.values()).flatMap((values) =>
    values.map((event) => symbolOf(event.ticker)).filter(Boolean))])].sort();
  console.error(`Replayed ${rows.length}/${filingSnapshot.purchaseRows} purchase lines; ${symbols.length} price symbols.`);
  for (const [id, values] of events) console.error(`${id}: ${values.length} candidates after warmup`);
  if (args.has("--replay-only")) return;

  const priceSnapshot = args.has("--snapshot-prices") ? await snapshotPrices(symbols) : await readGzip<PriceSnapshot>(pricePath);
  for (const symbol of symbols) {
    if (!Object.hasOwn(priceSnapshot.prices, symbol)) throw new Error(`Snapshot lacks ${symbol}; refresh prices.`);
  }
  const spy = priceSnapshot.prices[BENCHMARK]?.bars ?? [];
  if (spy[0]?.date !== PRICE_START || spy.at(-1)?.date !== AS_OF || spy.length < 200) throw new Error("SPY calendar is incomplete");
  const closes = new Map(Object.entries(priceSnapshot.prices).map(([symbol, { bars }]) =>
    [symbol, new Map(bars.map((bar) => [bar.date, bar.close]))]));

  let unknownDrop = 0;
  events.set(DROP, events.get(OFFICER)!.filter((event) => {
    const series = closes.get(symbolOf(event.ticker));
    const filed = event.filing_date!;
    const base = firstOnOrAfter(spy, filed);
    const window = spy.slice(Math.max(0, base - 22), base).flatMap(({ date }) => {
      const close = series?.get(date);
      return close ? [{ date, close }] : [];
    });
    if (window.length !== 22) {
      unknownDrop += 1;
      return false;
    }
    const change = change1mFromBars(window);
    return change !== null && change <= -15;
  }));

  const evaluated = new Map([...events].map(([id, values]) =>
    [id, new Map(HORIZONS.map((horizon) => [horizon, evaluate(values, horizon, spy, priceSnapshot.prices, closes)]))]));
  const primaryRows = [DEFAULT, OFFICER].map((id) => ({ id, ...summarize(evaluated.get(id)!.get(PRIMARY)!.train) }));
  const selected = primaryRows
    .filter((row) => row.n >= MIN_TRAIN_TRADES)
    .sort((a, b) => b.excess! - a.excess! || a.id.localeCompare(b.id))[0]?.id ?? null;
  const primary = selected ? evaluated.get(selected)!.get(PRIMARY)!.test : [];
  const comparator = selected ? evaluated.get(selected === DEFAULT ? OFFICER : DEFAULT)!.get(PRIMARY)!.test : [];
  const tradeKey = (trade: Trade) => `${trade.issuer}:${trade.entry}`;
  const primaryKeys = new Set(primary.map(tradeKey));
  const comparatorKeys = new Set(comparator.map(tradeKey));
  const lastMature = (horizon: Horizon) => spy[spy.length - 1 - horizon]!.date;
  const statusCounts: Record<string, number> = {};
  for (const { status } of Object.values(priceSnapshot.prices)) bump(statusCounts, status);
  const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

  const result = {
    parameters: { FIRST_FILING, FIRST_ENTRY_COHORT, SPLIT, AS_OF, PRICE_START, PRIMARY, MIN_TRAIN_TRADES },
    filings: {
      extractedAt: filingSnapshot.extractedAt, sha256: await sha256(filingPath), rows: filingSnapshot.purchaseRows,
      used: rows.length, exclusions,
      accessions: new Set(rows.map((row) => row.accession)).size,
      issuers: new Set(rows.map((row) => row.issuerCik)).size, filingDays: new Set(rows.map((row) => row.filed)).size,
      nullStake: rows.filter((row) => row.stakeChangePct === null).length,
      noSymbol: rows.filter((row) => !symbolOf(row.ticker)).length,
      noOwnership: rows.filter((row) => !row.ownership).length,
      dispositionCodeP: rows.filter((row) => row.acquiredDisposed === "D").length,
      coverage: filingSnapshot.sourceCoverage,
    },
    prices: {
      fetchedAt: priceSnapshot.fetchedAt, sha256: await sha256(pricePath), symbols: symbols.length, statusCounts,
      spySessions: spy.length, lastMatureEntry: Object.fromEntries(HORIZONS.map((horizon) => [horizon, lastMature(horizon)])),
    },
    configurations: Object.fromEntries([...evaluated].map(([id, byHorizon]) => [
      id, {
        signals: {
          clusters: events.get(id)!.filter((event) => event.kind === "cluster_usa").length,
          singles: events.get(id)!.filter((event) => event.kind === "single_usa").length,
          firstBuyOnlySingles: events.get(id)!.filter(isFirstBuyOnly).length,
        },
        horizons: Object.fromEntries([...byHorizon].map(([horizon, { counts, train, test }]) =>
          [horizon, { counts, train: summarize(train), test: summarize(test) }])),
      },
    ])),
    unknownDrop,
    selected,
    primaryTestByTrigger: Object.fromEntries([DEFAULT, OFFICER].map((id) => {
      const test = evaluated.get(id)!.get(PRIMARY)!.test;
      return [id, {
        clusters: summarize(test.filter((trade) => trade.kind === "cluster_usa")),
        otherSingles: summarize(test.filter((trade) => trade.kind === "single_usa" && !trade.firstBuyOnly)),
        firstBuyOnlySingles: summarize(test.filter((trade) => trade.firstBuyOnly)),
      }];
    })),
    primaryComparison: {
      overlap: summarize(primary.filter((trade) => comparatorKeys.has(tradeKey(trade)))),
      selectedOnly: summarize(primary.filter((trade) => !comparatorKeys.has(tradeKey(trade)))),
      comparatorOnly: summarize(comparator.filter((trade) => !primaryKeys.has(tradeKey(trade)))),
      bootstrap: blockBootstrap(primary, comparator, firstAfter(spy, SPLIT), spy.length - 1 - PRIMARY, PRIMARY),
      bootstrapShorterBlocks: blockBootstrap(primary, comparator, firstAfter(spy, SPLIT), spy.length - 1 - PRIMARY, 20),
      months: Object.fromEntries([...new Set([...primary, ...comparator].map((trade) => trade.filed.slice(0, 7)))].map((month) => [
        month, {
          selected: summarize(primary.filter((trade) => trade.filed.startsWith(month))),
          comparator: summarize(comparator.filter((trade) => trade.filed.startsWith(month))),
        },
      ])),
    },
    sameFilingDaySensitivity: Object.fromEntries([DEFAULT, OFFICER].map((id) => [
      id, Object.fromEntries(HORIZONS.map((horizon) => {
        const sameDay = evaluate(events.get(id)!, horizon, spy, priceSnapshot.prices, closes, true);
        return [horizon, { train: summarize(sameDay.train), test: summarize(sameDay.test) }];
      })),
    ])),
  };
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  console.error(`Wrote ${resultPath}`);
}
