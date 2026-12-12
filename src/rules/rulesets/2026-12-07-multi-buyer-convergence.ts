import type {
  ClusterRuleInput,
  Purchase,
  Ruleset,
  RulesetMetadata,
  SingleTradeRuleInput,
} from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 3,
  minBuyCluster: 0,
  clusterMinInsiders: 2,
  minTotal: 0,
  bigTrade: 1_000_000,
  stakeJumpPct: 25,
  dropPct: 0,
  expireDays: 3,
  singleBigEnabled: false,
});

function day(value: string, offset: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export default class MultiBuyerConvergence implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Multi-buyer convergence prototype",
    thresholds,
    description: {
      cluster: "At least two distinct non-10%-owner buyers in three calendar days, including one officer; no dollar escalation.",
      single: "Disabled; this prototype is a breadth-only cluster rule.",
    },
  };

  matches(purchase: Purchase, visibleHistory: readonly Purchase[]): boolean {
    if (purchase.code !== "P" || !purchase.issuerCik || !purchase.filed) return false;
    const start = day(purchase.filed, -2);
    const rows = visibleHistory.filter((row) =>
      row.issuerCik === purchase.issuerCik && row.code === "P" &&
      row.filed >= start && row.filed <= purchase.filed && !row.isTenPercent &&
      row.ownerCik && row.value > 0
    );
    const buyers = new Map<string, Purchase>();
    for (const row of rows) {
      if (!buyers.has(row.ownerCik) || row.isOfficer) buyers.set(row.ownerCik, row);
    }
    return buyers.size >= 2 && [...buyers.values()].some((row) => row.isOfficer);
  }

  qualityMinimumCluster({ buyerCount }: ClusterRuleInput): string | null {
    return buyerCount >= thresholds.clusterMinInsiders
      ? "non-10%-owner breadth with officer; history-aware matches() is required"
      : null;
  }

  qualitySingleTrade(_trade: SingleTradeRuleInput): boolean {
    return false;
  }
}
