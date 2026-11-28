import assert from "node:assert/strict";
import { test } from "node:test";

import { createLogger } from "../src/logger.ts";
import {
  PriceEnricher,
  barsFromYahoo,
  change1mFromBars,
} from "../src/market/prices.ts";
import type { FetchLike } from "../src/http.ts";

function chart(bars: Array<{ day: string; close: number }>) {
  const start = Date.parse(`${bars[0]?.day ?? "2026-01-01"}T00:00:00.000Z`);
  return {
    chart: {
      result: [
        {
          timestamp: bars.map((_, index) => Math.floor((start + index * 86_400_000) / 1000)),
          indicators: {
            adjclose: [{ adjclose: bars.map((bar) => bar.close) }],
            quote: [{ close: bars.map((bar) => bar.close) }],
          },
        },
      ],
      error: null,
    },
  };
}

function series(count: number, first: number, last: number) {
  return Array.from({ length: count }, (_, index) => ({
    day: `2026-10-${String(index + 1).padStart(2, "0")}`,
    close: first + ((last - first) * index) / (count - 1),
  }));
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function enricher(fetchImpl: FetchLike, timeoutMs = 1_000) {
  return new PriceEnricher({
    priceApiUrl: "https://prices.test/chart",
    logger: createLogger("error"),
    fetchImpl,
    timeoutMs,
    maxConsecutiveFailures: 3,
    breakerCooldownMs: 60_000,
  });
}

test("change1mFromBars measures a month against the reference close", () => {
  const bars = [
    ...Array.from({ length: 30 }, (_, index) => ({ date: `2026-11-${index + 1}`, close: 100 })),
  ];
  bars[bars.length - 1] = { date: "2026-11-30", close: 80 };
  // 30 bars, reference is 21 bars back -> 100, last 80 -> -20%.
  assert.equal(change1mFromBars(bars, 21), -20);

  assert.equal(change1mFromBars([{ date: "2026-11-30", close: 100 }], 21), null);
  assert.equal(change1mFromBars([], 21), null);
});

test("barsFromYahoo aligns timestamps and skips empty closes", () => {
  const bars = barsFromYahoo({
    chart: {
      result: [
        {
          timestamp: [1, 2, 3],
          indicators: {
            adjclose: [{ adjclose: [10, null, 12] }],
            quote: [{ close: [10, null, 12] }],
          },
        },
      ],
    },
  });
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { date: "1970-01-01", close: 10 });
});

test("PriceEnricher returns change1m and caches the ticker", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return response(chart(series(30, 100, 75)));
  };
  const prices = enricher(fetchImpl);

  const first = await prices.forTicker("aapl");
  assert.ok(first);
  // 30 bars, reference 21 bars back is 93.1, last close 75 -> -19.44%.
  assert.equal(first.change1m, -19.44);
  const second = await prices.forTicker("AAPL");
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
  assert.equal(prices.snapshot().cache_hits, 1);
  assert.equal(prices.snapshot().requests, 1);
});

test("PriceEnricher treats a timeout as missing data, not as an error", async () => {
  const fetchImpl: FetchLike = async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  const prices = enricher(fetchImpl);
  const result = await prices.forTicker("MSFT");
  assert.equal(result, null);
  assert.equal(prices.snapshot().failures, 1);
  assert.match(prices.snapshot().last_error ?? "", /timeout/i);
});

test("PriceEnricher stops calling the API after repeated failures", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return new Response("rate limited", { status: 429 });
  };
  const prices = enricher(fetchImpl);

  for (const ticker of ["AAA", "BBB", "CCC"]) {
    assert.equal(await prices.forTicker(ticker), null);
  }
  assert.equal(calls, 3);
  assert.ok(prices.snapshot().breaker_open_until);

  assert.equal(await prices.forTicker("DDD"), null);
  assert.equal(calls, 3, "breaker must short-circuit the request");
});

test("PriceEnricher ignores malformed tickers without a request", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return response(chart(series(30, 10, 11)));
  };
  const prices = enricher(fetchImpl);
  assert.equal(await prices.forTicker(""), null);
  assert.equal(await prices.forTicker("not a ticker"), null);
  assert.equal(calls, 0);
});
