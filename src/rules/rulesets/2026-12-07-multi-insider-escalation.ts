import type {
  ClusterRuleInput,
  Purchase,
  Ruleset,
  RulesetMetadata,
  SingleTradeRuleInput,
} from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 5,
  minBuyCluster: 0,
  clusterMinInsiders: 2,
  minTotal: 0,
  bigTrade: 1_000_000,
  stakeJumpPct: 25,
  dropPct: 15,
  expireDays: 5,
  singleBigEnabled: false,
});

function day(value: string, offset: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function percentile90(values: readonly number[]): number | null {
  if (values.length < 10) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.9) - 1] ?? null;
}

export default class MultiInsiderEscalation implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Issuer-relative multi-insider escalation prototype",
    thresholds,
    description: {
      cluster: "At least two buyers and a buyer-count or total-value observation at or above the issuer's historical 90th percentile.",
      single: "Disabled; this prototype is a historical cluster rule.",
    },
  };

  matches(purchase: Purchase, visibleHistory: readonly Purchase[]): boolean {
    if (purchase.code !== "P" || !purchase.issuerCik || !purchase.filed) return false;
    const start = day(purchase.filed, -4);
    const rows = visibleHistory.filter((row) =>
      row.issuerCik === purchase.issuerCik && row.code === "P" && row.filed >= start &&
      row.filed <= purchase.filed && row.ownerCik && row.value > 0
    );
    const owners = new Set(rows.map((row) => row.ownerCik));
    if (owners.size < 2) return false;
    const total = rows.reduce((sum, row) => sum + row.value, 0);

    const endpoints = [...new Set(visibleHistory
      .filter((row) => row.issuerCik === purchase.issuerCik && row.code === "P" &&
        row.filed < start)
      .map((row) => row.filed))].sort();
    const priorCounts: number[] = [];
    const priorTotals: number[] = [];
    for (const endpoint of endpoints) {
      const windowStart = day(endpoint, -4);
      const prior = visibleHistory.filter((row) =>
        row.issuerCik === purchase.issuerCik && row.code === "P" &&
        row.filed >= windowStart && row.filed <= endpoint && row.ownerCik && row.value > 0
      );
      priorCounts.push(new Set(prior.map((row) => row.ownerCik)).size);
      priorTotals.push(prior.reduce((sum, row) => sum + row.value, 0));
    }
    const count90 = percentile90(priorCounts);
    const total90 = percentile90(priorTotals);
    return count90 !== null && total90 !== null &&
      (owners.size >= count90 || total >= total90);
  }

  qualityMinimumCluster({ buyerCount, totalValue }: ClusterRuleInput): string | null {
    return buyerCount >= thresholds.clusterMinInsiders && totalValue >= thresholds.minTotal
      ? "issuer-relative escalation; history-aware matches() is required"
      : null;
  }

  qualitySingleTrade(_trade: SingleTradeRuleInput): boolean {
    return false;
  }
}
