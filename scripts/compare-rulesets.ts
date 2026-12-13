import { z } from "zod";
import { createLogger } from "../src/logger.ts";
import { loadConfig } from "../src/config.ts";
import { PostgresDb } from "../src/db-pg.ts";
import { compareRulesets, summarizeComparisonReturns } from "../src/eval/compare-rulesets.ts";
import { evaluateSignalOutcome, loadEvaluationBenchmark } from "../src/eval/returns.ts";
import { DEFAULT_RULESET, isRulesetId, type RulesetId } from "../src/rules/registry.ts";
import { YahooMarketData } from "../src/market/yahoo.ts";

const [from, to, benchmarkThrough, ...requested] = process.argv.slice(2);
const date = z.iso.date();
if (!from || !to || !date.safeParse(from).success || !date.safeParse(to).success || from > to ||
  (benchmarkThrough !== undefined && (!date.safeParse(benchmarkThrough).success || benchmarkThrough < to))) {
  throw new Error("Usage: node scripts/compare-rulesets.ts FROM TO [RETURN_THROUGH] [RULESET_ID ...]");
}
const ids: RulesetId[] = [];
for (const requestedId of requested.length ? requested : [DEFAULT_RULESET, "2026-12-06-officer-or-breadth"]) {
  if (!isRulesetId(requestedId)) throw new Error(`Unknown ruleset: ${requestedId}`);
  if (!ids.includes(requestedId)) ids.push(requestedId);
}
if (ids.length < 2) throw new Error("Choose at least two distinct rulesets");

const config = loadConfig();
if (!config.databaseUrl) throw new Error("DATABASE_URL is required");
const logger = createLogger("warn", "ruleset-comparison");
const db = await PostgresDb.openReadOnly(config.databaseUrl, logger);
try {
  const now = benchmarkThrough ? new Date(`${benchmarkThrough}T23:59:59.999Z`) : undefined;
  const marketData = new YahooMarketData(config.priceApiUrl);
  const benchmark = now ? await loadEvaluationBenchmark(from, now, { priceApiUrl: config.priceApiUrl, marketData }) : undefined;
  const result = await compareRulesets(db, {
    from, to, rulesetIds: ids,
    returns: now ? async (event) => {
      const evaluation = await evaluateSignalOutcome(event, { mockMode: false, priceApiUrl: config.priceApiUrl, marketData, now, benchmark, logger });
      if (evaluation.status === "provider_error") throw new Error(`Return data unavailable for ${event.ticker}`);
      return evaluation.status === "evaluated" ? evaluation.rows : [];
    } : undefined,
  });
  console.log(JSON.stringify({
    ...result,
    return_through: benchmarkThrough ?? null,
    results: result.results.map((run) => ({
      ...run,
      coverage: run.signals.length,
      horizons: summarizeComparisonReturns(run.returns),
    })),
  }, null, 2));
} finally {
  await db.close();
}
