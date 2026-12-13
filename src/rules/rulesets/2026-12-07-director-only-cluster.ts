import type {
  ClusterRuleInput,
  Purchase,
  Ruleset,
  RulesetMetadata,
  SingleTradeRuleInput,
} from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 10,
  minBuyCluster: 0,
  clusterMinInsiders: 2,
  minTotal: 250_000,
  bigTrade: 1_000_000,
  stakeJumpPct: 25,
  dropPct: 15,
  expireDays: 10,
  singleBigEnabled: false,
});

function day(value: string, offset: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export default class DirectorOnlyCluster implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Director-only cluster prototype",
    thresholds,
    description: {
      cluster: "At least two distinct non-officer, non-10%-owner directors in ten calendar days, no plan flags, total at least $250,000.",
      single: "Disabled; this prototype is a director-only cluster rule.",
    },
  };

  matches(purchase: Purchase, visibleHistory: readonly Purchase[]): boolean {
    if (purchase.code !== "P" || !purchase.issuerCik || !purchase.filed) return false;
    const start = day(purchase.filed, -9);
    const rows = visibleHistory.filter((row) =>
      row.issuerCik === purchase.issuerCik && row.code === "P" &&
      row.filed >= start && row.filed <= purchase.filed && row.isDirector &&
      !row.isOfficer && !row.isTenPercent && !row.plan10b5_1 &&
      row.ownerCik && row.value > 0
    );
    const owners = new Set(rows.map((row) => row.ownerCik));
    const total = rows.reduce((sum, row) => sum + row.value, 0);
    return owners.size >= thresholds.clusterMinInsiders && total >= thresholds.minTotal;
  }

  qualityMinimumCluster({ buyerCount, totalValue }: ClusterRuleInput): string | null {
    return buyerCount >= thresholds.clusterMinInsiders && totalValue >= thresholds.minTotal
      ? "director-only cluster; history-aware matches() is required"
      : null;
  }

  qualitySingleTrade(_trade: SingleTradeRuleInput): boolean {
    return false;
  }
}
