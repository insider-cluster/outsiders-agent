import type { AgentDb } from "../db-interface.ts";
import type { EvalRow } from "../db-records.ts";
import { addDays, evaluateWithRuleset, issuerKeyOf, ownerKeyOf } from "../rules/cluster.ts";
import { getRuleset, type RulesetId } from "../rules/registry.ts";
import type { CorrelationState, Purchase, SignalEvent } from "../rules/types.ts";
import { HORIZONS } from "./horizons.ts";

type ComparisonHistory = Pick<AgentDb, "purchasesFiledOn" | "allPurchasesForIssuer">;

export async function compareRulesets(
  db: ComparisonHistory,
  options: {
    from: string;
    to: string;
    rulesetIds: readonly RulesetId[];
    returns?: (event: SignalEvent) => Promise<EvalRow[]>;
    signal?: AbortSignal;
  },
) {
  const { from, to, returns } = options;
  const histories = new Map<string, Purchase[]>();
  const runs = options.rulesetIds.map((id) => ({
    id,
    ruleset: getRuleset(id),
    state: new Map<string, CorrelationState>(),
    events: new Map<string, SignalEvent>(),
  }));
  let purchaseCount = 0;

  for (let day = from; day <= to; day = addDays(day, 1)) {
    options.signal?.throwIfAborted();
    const filings = await db.purchasesFiledOn(day);
    const observed = new Map<string, Purchase[]>();
    const now = new Date(`${day}T23:59:59.999Z`);
    for (const purchase of filings) {
      options.signal?.throwIfAborted();
      if (purchase.code !== "P" || !purchase.issuerCik) continue;
      purchaseCount += 1;
      let history = observed.get(purchase.issuerCik);
      if (!history) {
        let issuer = histories.get(purchase.issuerCik);
        if (!issuer) {
          issuer = await db.allPurchasesForIssuer(purchase.issuerCik);
          histories.set(purchase.issuerCik, issuer);
        }
        history = issuer.filter((row) => row.filed && row.filed < day);
        observed.set(purchase.issuerCik, history);
      }
      history.push(purchase);

      const issuer = issuerKeyOf(purchase);
      const singleKey = `single:${issuer}:${ownerKeyOf(purchase)}`;
      for (const run of runs) {
        let detection = evaluateWithRuleset(purchase, history, run, { now, state: run.state.get(`cluster:${issuer}`) });
        const singleState = detection?.stateKey === singleKey ? run.state.get(singleKey) : undefined;
        if (singleState) detection = evaluateWithRuleset(purchase, history, run, { now, state: singleState });
        if (!detection || run.events.has(detection.event.event_id)) continue;
        const { stateKey, count, total, expiresAt, event } = detection;
        run.state.set(stateKey, { key: stateKey, lastCount: count, lastTotal: total, lastEventId: event.event_id, expiresAt });
        run.events.set(event.event_id, event);
      }
    }
  }

  const results = [];
  for (const { id, events } of runs) {
    const signals = [...events.values()];
    const evaluated: EvalRow[] = [];
    if (returns) {
      for (const signal of signals) {
        options.signal?.throwIfAborted();
        evaluated.push(...await returns(signal));
      }
    }
    results.push({
      ruleset: id,
      signals,
      returns: evaluated,
    });
  }
  return { from, to, purchases: purchaseCount, results };
}

export function summarizeComparisonReturns(rows: readonly EvalRow[]) {
  return HORIZONS.map((horizon) => {
    const values = rows.filter((row) => row.horizon === horizon).flatMap((row) => row.excessPct ?? []);
    return {
      horizon,
      comparable: values.length,
      avg_excess: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    };
  });
}
