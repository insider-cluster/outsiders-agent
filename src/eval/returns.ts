/**
 * Signal return evaluation at 1, 5, 20 and 60 trading days versus SPY.
 *
 * Mirrors /workspace/outsiders/Eval/app/performance.py: entry is the first
 * close after the publication date, returns use adjusted closes, horizons are
 * trading days, and a horizon stays empty until enough bars exist.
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

export const HORIZONS = [1, 5, 20, 60] as const;
export type Horizon = (typeof HORIZONS)[number];
export const BENCHMARK = "SPY";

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
  options: EvalOptions,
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
    const value = adjusted[index] ?? close[index];
    if (timestamp === undefined || value === null || value === undefined) continue;
    bars.push({
      date: isoDay(new Date(timestamp * 1000)),
      close: Number(value),
    });
  }
  return bars;
}

function entryIndex(series: readonly PriceBar[], published: string): number {
  return series.findIndex((bar) => bar.date > published);
}

function returnsFor(
  series: readonly PriceBar[],
  entry: number,
): Map<number, number> {
  const result = new Map<number, number>();
  const base = series[entry]?.close;
  if (!base) return result;
  for (const horizon of HORIZONS) {
    const bar = series[entry + horizon];
    if (!bar) continue;
    result.set(horizon, round(bar.close / base - 1));
  }
  return result;
}

function yahooSymbol(ticker: string): string {
  return ticker.trim().toUpperCase().replaceAll(".", "-");
}

/**
 * Evaluate one signal. Returns zero rows if it has too few insiders, the ticker
 * is missing, the price API fails, or no trading day is available yet.
 */
export async function evaluateSignal(
  event: SignalEvent,
  options: EvalOptions,
): Promise<EvalRow[]> {
  if (event.insider_count < options.minInsiders || !event.ticker) return [];
  const published = event.generated_at.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(published)) return [];
  const now = options.now ?? new Date();

  let series: PriceBar[];
  let benchmark: PriceBar[];
  let source: "yahoo" | "synthetic";
  try {
    if (options.mockMode) {
      series = syntheticSeries(event.ticker, published);
      benchmark = syntheticSeries(BENCHMARK, published);
      source = "synthetic";
    } else {
      const start = addDays(new Date(`${published}T00:00:00.000Z`), -10);
      series = await fetchYahooSeries(yahooSymbol(event.ticker), start, now, options);
      benchmark = await fetchYahooSeries(BENCHMARK, start, now, options);
      source = "yahoo";
    }
  } catch (error) {
    options.logger.warn("return evaluation skipped", {
      ticker: event.ticker,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }

  const entry = entryIndex(series, published);
  if (entry < 0) return [];
  const entryBar = series[entry];
  if (!entryBar) return [];
  const benchmarkEntry = benchmark.findIndex((bar) => bar.date >= entryBar.date);
  const signalReturns = returnsFor(series, entry);
  const spyReturns = benchmarkEntry >= 0 ? returnsFor(benchmark, benchmarkEntry) : new Map();

  const rows: EvalRow[] = [];
  for (const horizon of HORIZONS) {
    const signalReturn = signalReturns.get(horizon);
    if (signalReturn === undefined) continue;
    const spyReturn = spyReturns.get(horizon) ?? null;
    rows.push({
      eventId: event.event_id,
      ticker: event.ticker,
      horizon,
      entryDate: entryBar.date,
      entryPrice: entryBar.close,
      returnPct: signalReturn,
      spyReturnPct: spyReturn,
      excessPct: spyReturn === null ? null : round(signalReturn - spyReturn),
      source,
      evaluatedAt: now.toISOString(),
    });
  }
  return rows;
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
