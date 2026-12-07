import { readJson, type FetchLike } from "../http.ts";

export interface PriceBar {
  date: string;
  close: number;
}

export interface MarketData {
  dailyBars(symbol: string, options: {
    start: Date;
    end: Date;
    close: "adjusted-series" | "per-bar-fallback";
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<PriceBar[]>;
}

interface YahooChartResponse {
  chart?: {
    error?: { code?: string } | null;
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        adjclose?: Array<{ adjclose?: Array<number | null> }>;
        quote?: Array<{ close?: Array<number | null> }>;
      };
    }>;
  };
}

export function yahooSymbol(ticker: string): string {
  return ticker.trim().toUpperCase().replaceAll(".", "-");
}

export function barsFromYahoo(
  body: YahooChartResponse,
  policy: "adjusted-series" | "per-bar-fallback" = "per-bar-fallback",
): PriceBar[] {
  const result = body.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const adjusted = result?.indicators?.adjclose?.[0]?.adjclose ?? [];
  const raw = result?.indicators?.quote?.[0]?.close ?? [];
  const bars: PriceBar[] = [];
  for (const [index, timestamp] of timestamps.entries()) {
    const value = policy === "per-bar-fallback"
      ? adjusted[index] ?? raw[index]
      : (adjusted.length > 0 ? adjusted : raw)[index];
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp) ||
        typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    bars.push({ date: new Date(timestamp * 1000).toISOString().slice(0, 10), close: value });
  }
  return bars.sort((a, b) => a.date.localeCompare(b.date));
}

export class YahooMarketData implements MarketData {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(baseUrl: string, fetchImpl: FetchLike = fetch) {
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
  }

  async dailyBars(symbol: string, options: Parameters<MarketData["dailyBars"]>[1]): Promise<PriceBar[]> {
    const { start, end, timeoutMs, close, signal } = options;
    const url = new URL(`${this.baseUrl}/${encodeURIComponent(yahooSymbol(symbol))}`);
    url.searchParams.set("period1", String(Math.floor(start.getTime() / 1000)));
    url.searchParams.set("period2", String(Math.floor(end.getTime() / 1000)));
    url.searchParams.set("interval", "1d");
    url.searchParams.set("includeAdjustedClose", "true");
    if (close === "adjusted-series") url.searchParams.set("events", "history");
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await this.fetchImpl(url.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; OutsidersAgent/0.1)",
        Accept: "application/json",
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Price API HTTP ${response.status}`);
    }
    const body = await readJson<YahooChartResponse>(response);
    if (body.chart?.error) throw new Error("Price API returned a chart error");
    return barsFromYahoo(body, close);
  }
}
