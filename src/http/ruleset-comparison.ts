import type { Hono } from "hono";
import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { EvalRow } from "../db-records.ts";
import { compareRulesets, summarizeComparisonReturns } from "../eval/compare-rulesets.ts";
import { evaluateSignalOutcome, loadEvaluationBenchmark } from "../eval/returns.ts";
import type { Logger } from "../logger.ts";
import { YahooMarketData, type MarketData } from "../market/yahoo.ts";
import { isRulesetId, RULESETS } from "../rules/registry.ts";
import type { SignalEvent } from "../rules/types.ts";

const day = z.iso.date();
const requestSchema = z.strictObject({
  from: day,
  to: day,
  rulesets: z.array(z.string()).min(2).max(Object.keys(RULESETS).length),
  return_through: day.optional(),
});
const dateKey = (event: SignalEvent) => `${event.event_id}:${event.filing_date}`;
const priceKey = (event: SignalEvent) => `${event.filing_date}:${event.ticker}`;

async function compareReturns(
  events: readonly SignalEvent[],
  from: string,
  through: string | undefined,
  options: { priceApiUrl: string; marketData: MarketData; logger: Logger; signal: AbortSignal },
) {
  const rows = new Map<string, EvalRow[]>();
  let priceErrors = false;
  if (!through || events.length === 0) return { rows, priceErrors };

  // Process observations in filing order so a pricing deadline cannot favor
  // the first selected ruleset. Shared observations reuse the same prices.
  const observations = new Map(events.map((event) => [priceKey(event), event]));
  const now = new Date(Math.min(Date.now(), Date.parse(`${through}T23:59:59.999Z`)));
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]);
  const benchmark = await loadEvaluationBenchmark(from, now, { ...options, signal }).catch(() => []);
  options.signal.throwIfAborted();
  if (!benchmark.length) return { rows, priceErrors: true };
  for (const key of [...observations.keys()].sort()) {
    if (signal.aborted) return { rows, priceErrors: true };
    const outcome = await evaluateSignalOutcome(observations.get(key)!, {
      ...options, mockMode: false, benchmark, now, signal,
    }).catch((error: unknown) => {
      options.signal.throwIfAborted();
      if (!signal.aborted) throw error;
      return { status: "provider_error" } as const;
    });
    if (outcome.status === "evaluated") rows.set(key, outcome.rows);
    if (outcome.status === "provider_error") priceErrors = true;
  }
  return { rows, priceErrors };
}

export function registerRulesetComparison(app: Hono, { config, db, logger, marketData }: {
  config: Pick<AppConfig, "admin" | "mockMode" | "priceApiUrl">;
  db: Pick<AgentDb, "purchasesFiledOn" | "allPurchasesForIssuer">;
  logger: Logger;
  marketData?: MarketData;
}): void {
  let comparing = false;
  const market = marketData ?? new YahooMarketData(config.priceApiUrl);

  app.post("/api/admin/rules/comparison", async (c) => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("x-outsiders-action") !== "compare-rulesets") {
      return c.json({ error: "invalid_action" }, 400);
    }
    const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_comparison", detail: "Choose a valid date range and at least two rulesets." }, 400);
    const { from, to, rulesets, return_through: returnThrough } = parsed.data;
    const ids = rulesets.filter(isRulesetId);
    if (ids.length !== rulesets.length || new Set(ids).size !== ids.length) {
      return c.json({ error: "invalid_rulesets", detail: "Choose distinct registered rulesets." }, 400);
    }
    const today = new Date().toISOString().slice(0, 10);
    if (from > to || to > today || (returnThrough && (returnThrough < to || returnThrough > today))) {
      return c.json({ error: "invalid_dates", detail: "Use past or current filing dates. The return cutoff must be on or after the last filing date." }, 400);
    }
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days > config.admin.captureMaxDays) {
      return c.json({ error: "range_too_long", detail: `Choose a filing range of ${config.admin.captureMaxDays} days or fewer.` }, 400);
    }
    if (returnThrough && config.mockMode) {
      return c.json({ error: "returns_unavailable", detail: "Market returns are unavailable for mock filings." }, 400);
    }
    if (comparing) {
      return c.json({ error: "comparison_busy", detail: "A ruleset comparison is already running. Try again shortly." }, 409);
    }

    comparing = true;
    const signal = c.req.raw.signal;
    try {
      const report = await compareRulesets(db, { from, to, rulesetIds: ids, signal });
      const events = report.results.flatMap((run) => run.signals);
      const prices = await compareReturns(events, from, returnThrough, {
        priceApiUrl: config.priceApiUrl, marketData: market, logger, signal,
      });

      const detectedBy = new Map<string, number>();
      for (const event of events) {
        const key = dateKey(event);
        detectedBy.set(key, (detectedBy.get(key) ?? 0) + 1);
      }
      return c.json({
        from, to, purchases: report.purchases, return_through: returnThrough ?? null,
        price_errors: prices.priceErrors,
        results: report.results.map((run) => ({
          ruleset: run.ruleset,
          label: RULESETS[run.ruleset].metadata.label,
          signals: run.signals.length,
          clusters: run.signals.filter((event) => event.kind === "cluster_usa").length,
          singles: run.signals.filter((event) => event.kind === "single_usa").length,
          exclusive: run.signals.filter((event) => detectedBy.get(dateKey(event)) === 1).length,
          horizons: summarizeComparisonReturns(run.signals.flatMap((event) => prices.rows.get(priceKey(event)) ?? [])),
          recent: run.signals.slice(-10).reverse().map((event) => ({
            ticker: event.ticker,
            issuer: event.issuer_name,
            filed: event.filing_date,
            kind: event.kind,
            sec_url: event.sec_url,
          })),
        })),
      });
    } finally {
      comparing = false;
    }
  });
}
