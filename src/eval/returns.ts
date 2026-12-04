/**
 * Signal return evaluation at 20, 40 and 60 trading days versus SPY.
 *
 * Returns use the SEC filing date and adjusted closes. SPY supplies the
 * trading calendar so the stock and benchmark use the same entry and exit.
 *
 * Real mode uses the public Yahoo Finance chart endpoint. Mock mode generates
 * a deterministic synthetic series so the demo can show the full table with no
 * network access. Synthetic rows are labelled as such.
 */

import type { EvalRow } from "../db.ts";
import type { FetchLike } from "../http.ts";
import { readJson, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { SignalEvent } from "../rules/types.ts";

export const HORIZONS = [20, 40, 60] as const;
export type Horizon = (typeof HORIZONS)[number];
export const EVAL_HORIZONS_SQL = HORIZONS.join(", ");

export function isHorizon(value: number): value is Horizon {
  return HORIZONS.some((horizon) => horizon === value);
}
export const BENCHMARK = "SPY";
const marketClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

export interface PriceBar {
  date: string;
  close: number;
}

export interface EvalOptions {
  mockMode: boolean;
  minInsiders: number;
  priceApiUrl: string;
  logger: Logger;
  fetchImpl?: FetchLike;
  now?: Date;
  benchmark?: readonly PriceBar[];
  missingHorizons?: readonly Horizon[];
}

interface YahooChartResponse {
  chart?: {
    error?: { code?: string; description?: string } | null;
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        adjclose?: Array<{ adjclose?: Array<number | null> }>;
        quote?: Array<{ close?: Array<number | null> }>;
      };
    }>;
  };
}

function round(value: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number): Date {
  const copy = new Date(date.getTime());
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

export function lastCompletedMarketDay(now: Date): string {
  const parts = Object.fromEntries(marketClock.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  // Yahoo's daily bar can be present intraday. Use today's bar only after the
  // regular close (on early-close days this conservatively waits until 4 p.m.).
  return Number(parts.hour) >= 16 ? today : isoDay(addDays(new Date(today), -1));
}

/** Deterministic business-day series, used only when MOCK_MODE=true. */
export function syntheticSeries(symbol: string, startDate: string, days = 100): PriceBar[] {
  let seed = 0;
  for (const character of symbol.toUpperCase()) {
    seed = (seed * 31 + character.charCodeAt(0)) >>> 0;
  }
  let state = seed || 1;
  const random = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0xffffffff;
  };
  const isBenchmark = symbol.toUpperCase() === BENCHMARK;
  const drift = isBenchmark ? 0.0004 : ((seed % 7) - 2) * 0.0006;
  let close = 40 + (seed % 180);
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const bars: PriceBar[] = [];
  const cursor = new Date(start.getTime());
  while (bars.length < days) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const weekday = cursor.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const shock = (random() - 0.5) * (isBenchmark ? 0.008 : 0.024);
    close = Math.max(1, close * (1 + drift + shock));
    bars.push({ date: isoDay(cursor), close: round(close, 4) });
  }
  return bars;
}

async function fetchYahooSeries(
  symbol: string,
  start: Date,
  end: Date,
  options: Pick<EvalOptions, "priceApiUrl" | "fetchImpl">,
): Promise<PriceBar[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const period1 = Math.floor(start.getTime() / 1000);
  const period2 = Math.floor(end.getTime() / 1000);
  const url =
    `${options.priceApiUrl}/${encodeURIComponent(symbol)}` +
    `?period1=${period1}&period2=${period2}&interval=1d&events=history&includeAdjustedClose=true`;
  const response = await fetchImpl(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; OutsidersAgent/0.1)" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Price API HTTP ${response.status}: ${truncate(await response.text())}`);
  }
  const body = await readJson<YahooChartResponse>(response);
  if (body.chart?.error) {
    throw new Error(`Price API error: ${body.chart.error.description ?? body.chart.error.code ?? "unknown"}`);
  }
  const result = body.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const adjusted = result?.indicators?.adjclose?.[0]?.adjclose ?? [];
  const close = result?.indicators?.quote?.[0]?.close ?? [];
  const bars: PriceBar[] = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    const timestamp = timestamps[index];
    const value = adjusted.length ? adjusted[index] : close[index];
    if (timestamp === undefined || typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    bars.push({
      date: isoDay(new Date(timestamp * 1000)),
      close: Number(value),
    });
  }
  return bars.sort((a, b) => a.date.localeCompare(b.date));
}

function yahooSymbol(ticker: string): string {
  return ticker.trim().toUpperCase().replaceAll(".", "-");
}

export async function loadEvaluationBenchmark(
  filed: string,
  now: Date,
  options: Pick<EvalOptions, "priceApiUrl" | "fetchImpl">,
): Promise<PriceBar[]> {
  const completedThrough = lastCompletedMarketDay(now);
  const bars = await fetchYahooSeries(BENCHMARK, new Date(`${filed}T00:00:00.000Z`), now, options);
  return bars.filter((bar) => bar.date <= completedThrough);
}

/**
 * Evaluate one signal. Returns zero rows if it has too few insiders, the ticker
 * is missing, the price API fails, or no trading day is available yet.
 */
export async function evaluateSignal(
  event: SignalEvent,
  options: EvalOptions,
): Promise<EvalRow[]> {
  const symbol = yahooSymbol(event.ticker);
  if (event.insider_count < options.minInsiders || !symbol || symbol === "N/A") return [];
  const filed = event.filing_date?.slice(0, 10) || (options.mockMode ? event.generated_at.slice(0, 10) : "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(filed)) return [];
  const start = new Date(`${filed}T00:00:00.000Z`);
  if (!Number.isFinite(start.getTime()) || isoDay(start) !== filed) return [];
  const now = options.now ?? new Date();
  const completedThrough = lastCompletedMarketDay(now);
  if (!options.mockMode && filed >= completedThrough) return [];

  const source = options.mockMode ? "synthetic" : "yahoo";
  const wanted = options.missingHorizons ?? HORIZONS;
  if (wanted.length === 0) return [];
  try {
    const benchmark = options.mockMode
      ? syntheticSeries(BENCHMARK, filed)
      : options.benchmark ?? await loadEvaluationBenchmark(filed, now, options);
    const entry = benchmark.findIndex((bar) => bar.date >= filed);
    const benchmarkEntry = benchmark[entry];
    if (!benchmarkEntry || !wanted.some((horizon) => benchmark[entry + horizon])) return [];

    const series = options.mockMode
      ? syntheticSeries(event.ticker, filed)
      : await fetchYahooSeries(symbol, start, now, options);
    const closes = new Map(series.map((bar) => [bar.date, bar.close]));
    const entryPrice = closes.get(benchmarkEntry.date);
    if (!entryPrice) return [];

    const rows: EvalRow[] = [];
    for (const horizon of wanted) {
      const exit = benchmark[entry + horizon];
      if (!exit) continue;
      const exitPrice = closes.get(exit.date);
      if (!exitPrice) continue;
      const signalReturn = round(exitPrice / entryPrice - 1);
      const spyReturn = round(exit.close / benchmarkEntry.close - 1);
      rows.push({
        eventId: event.event_id,
        ticker: event.ticker,
        horizon,
        ...(event.filing_date ? { filingDate: filed } : {}),
        entryDate: benchmarkEntry.date,
        entryPrice,
        returnPct: signalReturn,
        spyReturnPct: spyReturn,
        excessPct: round(signalReturn - spyReturn),
        source,
        evaluatedAt: now.toISOString(),
      });
    }
    return rows;
  } catch (error) {
    options.logger.warn("return evaluation skipped", {
      ticker: event.ticker,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Human readable return table used by the demo script. */
export function formatEvalTable(rows: readonly EvalRow[]): string {
  if (rows.length === 0) return "no return data available";
  return rows
    .map((row) => {
      const signal = row.returnPct === null ? "n/a" : `${(row.returnPct * 100).toFixed(2)}%`;
      const spy = row.spyReturnPct === null ? "n/a" : `${(row.spyReturnPct * 100).toFixed(2)}%`;
      return `${row.horizon}d  signal ${signal}  SPY ${spy}  (${row.source})`;
    })
    .join("\n");
}
