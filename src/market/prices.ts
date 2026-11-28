/**
 * Yahoo Finance price enrichment.
 *
 * Supplies the `change1m` figure used by the DROP_PCT rule: the percentage
 * change between the latest close and the close about one trading month
 * earlier. The value is expressed in percentage points (for example -18.4 for
 * a 18.4% drop) because that is the unit of `DROP_PCT` and of the reason text.
 *
 * Every call is bounded by a timeout and the whole component degrades to
 * `null` instead of blocking ingestion. A circuit breaker stops hammering the
 * endpoint after repeated failures, and a short cache keeps one poll from
 * issuing the same request dozens of times.
 */

import type { FetchLike } from "../http.ts";
import { readJson, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { Enrichment } from "../rules/types.ts";

export interface PriceEnrichmentOptions {
  priceApiUrl: string;
  logger: Logger;
  fetchImpl?: FetchLike;
  /** Abort threshold for a single request. */
  timeoutMs?: number;
  /** How long a successful answer stays usable. */
  cacheTtlMs?: number;
  /** How long a failed answer is remembered, to avoid retry storms. */
  failureTtlMs?: number;
  /** Calendar days fetched before today; 45 covers a month of trading days. */
  lookbackDays?: number;
  /** Trading bars between the reference close and the latest close. */
  tradingDays?: number;
  /** Consecutive failures that open the breaker. */
  maxConsecutiveFailures?: number;
  /** How long the breaker stays open. */
  breakerCooldownMs?: number;
}

export interface PriceSnapshot {
  enabled: boolean;
  requests: number;
  cache_hits: number;
  failures: number;
  consecutive_failures: number;
  breaker_open_until: string | null;
  cached_tickers: number;
  last_error: string | null;
  last_change1m: number | null;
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

interface CacheEntry {
  value: Enrichment | null;
  expiresAt: number;
}

const SYMBOL = /^[A-Za-z0-9^=.\-]{1,12}$/;

function yahooSymbol(ticker: string): string {
  return ticker.trim().toUpperCase().replaceAll(".", "-");
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Extract aligned (date, close) pairs from a Yahoo chart payload. */
export function barsFromYahoo(body: YahooChartResponse): Array<{ date: string; close: number }> {
  const result = body.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const adjusted = result?.indicators?.adjclose?.[0]?.adjclose ?? [];
  const close = result?.indicators?.quote?.[0]?.close ?? [];
  const bars: Array<{ date: string; close: number }> = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    const timestamp = timestamps[index];
    const value = adjusted[index] ?? close[index];
    if (timestamp === undefined || value === null || value === undefined) continue;
    if (!Number.isFinite(value) || value <= 0) continue;
    bars.push({ date: new Date(timestamp * 1000).toISOString().slice(0, 10), close: Number(value) });
  }
  return bars;
}

/**
 * Percentage change between the last close and the close `tradingDays` bars
 * earlier. Returns null when the series is too short to be meaningful.
 */
export function change1mFromBars(
  bars: readonly { date: string; close: number }[],
  tradingDays = 21,
): number | null {
  if (bars.length < 2) return null;
  const last = bars.at(-1);
  if (!last) return null;
  const index = Math.max(0, bars.length - 1 - tradingDays);
  const reference = bars[index];
  if (!reference || reference.close <= 0) return null;
  return round((last.close / reference.close - 1) * 100, 2);
}

export class PriceEnricher {
  readonly enabled: boolean;
  private readonly url: string;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly lookbackDays: number;
  private readonly tradingDays: number;
  private readonly maxConsecutiveFailures: number;
  private readonly breakerCooldownMs: number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<Enrichment | null>>();
  private consecutiveFailures = 0;
  private breakerUntil = 0;
  private requests = 0;
  private cacheHits = 0;
  private failures = 0;
  private lastError: string | null = null;
  private lastChange1m: number | null = null;

  constructor(options: PriceEnrichmentOptions) {
    this.enabled = Boolean(options.priceApiUrl);
    this.url = options.priceApiUrl;
    this.logger = options.logger.child("prices");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 15 * 60_000;
    this.failureTtlMs = options.failureTtlMs ?? 60_000;
    this.lookbackDays = options.lookbackDays ?? 45;
    this.tradingDays = options.tradingDays ?? 21;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 5;
    this.breakerCooldownMs = options.breakerCooldownMs ?? 5 * 60_000;
  }

  snapshot(): PriceSnapshot {
    return {
      enabled: this.enabled,
      requests: this.requests,
      cache_hits: this.cacheHits,
      failures: this.failures,
      consecutive_failures: this.consecutiveFailures,
      breaker_open_until:
        this.breakerUntil > Date.now() ? new Date(this.breakerUntil).toISOString() : null,
      cached_tickers: this.cache.size,
      last_error: this.lastError,
      last_change1m: this.lastChange1m,
    };
  }

  /** Enrichment for one ticker, or null when it cannot be obtained in time. */
  async forTicker(ticker: string): Promise<Enrichment | null> {
    const raw = ticker?.trim() ?? "";
    if (!this.enabled || !SYMBOL.test(raw)) return null;
    if (this.breakerUntil > Date.now()) return null;

    const symbol = yahooSymbol(raw);
    const cached = this.cache.get(symbol);
    if (cached && cached.expiresAt > Date.now()) {
      this.cacheHits += 1;
      return cached.value;
    }

    const pending = this.inflight.get(symbol);
    if (pending) return pending;

    const request = this.fetchOne(symbol)
      .catch((error: unknown) => {
        this.recordFailure(symbol, error);
        return null;
      })
      .finally(() => {
        this.inflight.delete(symbol);
      });
    this.inflight.set(symbol, request);
    return request;
  }

  private async fetchOne(symbol: string): Promise<Enrichment | null> {
    const now = Date.now();
    const start = new Date(now - this.lookbackDays * 86_400_000);
    const url =
      `${this.url}/${encodeURIComponent(symbol)}` +
      `?period1=${Math.floor(start.getTime() / 1000)}` +
      `&period2=${Math.floor(now / 1000)}` +
      "&interval=1d&includeAdjustedClose=true";

    this.requests += 1;
    const response = await this.fetchImpl(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; OutsidersAgent/0.1)",
        Accept: "application/json",
      },
      // Hard timeout: a slow or blocked endpoint never stalls the poll.
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`price API HTTP ${response.status}: ${truncate(await response.text(), 120)}`);
    }
    const body = await readJson<YahooChartResponse>(response);
    if (body.chart?.error) {
      throw new Error(`price API error: ${body.chart.error.description ?? body.chart.error.code ?? "unknown"}`);
    }
    const change1m = change1mFromBars(barsFromYahoo(body), this.tradingDays);
    const value: Enrichment | null = change1m === null ? null : { change1m };
    this.cache.set(symbol, {
      value,
      expiresAt: Date.now() + (value ? this.cacheTtlMs : this.failureTtlMs),
    });
    this.consecutiveFailures = 0;
    this.lastChange1m = change1m;
    this.logger.debug("price enrichment", { ticker: symbol, change1m });
    return value;
  }

  private recordFailure(symbol: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.failures += 1;
    this.consecutiveFailures += 1;
    this.lastError = message;
    this.cache.set(symbol, { value: null, expiresAt: Date.now() + this.failureTtlMs });
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.breakerUntil = Date.now() + this.breakerCooldownMs;
      this.logger.warn("price enrichment paused after repeated failures", {
        failures: this.consecutiveFailures,
        cooldown_ms: this.breakerCooldownMs,
        error: message,
      });
      return;
    }
    this.logger.debug("price enrichment failed", { ticker: symbol, error: message });
  }
}
