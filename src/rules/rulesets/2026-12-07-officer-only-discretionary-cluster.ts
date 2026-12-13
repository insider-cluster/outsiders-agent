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
  clusterMinInsiders: 3,
  minTotal: 500_000,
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

export default class OfficerOnlyDiscretionaryCluster implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Officer-only discretionary cluster prototype",
    thresholds,
    description: {
      cluster: "At least three distinct non-10%-owner officers in five calendar days, no plan flags, total at least $500,000.",
      single: "Disabled; this prototype is a discretionary officer cluster rule.",
    },
  };

  matches(purchase: Purchase, visibleHistory: readonly Purchase[]): boolean {
    if (purchase.code !== "P" || !purchase.issuerCik || !purchase.filed) return false;
    const start = day(purchase.filed, -4);
    const rows = visibleHistory.filter((row) =>
      row.issuerCik === purchase.issuerCik && row.code === "P" &&
      row.filed >= start && row.filed <= purchase.filed && row.isOfficer &&
      !row.isTenPercent && !row.plan10b5_1 && row.ownerCik && row.value > 0
    );
    const owners = new Set(rows.map((row) => row.ownerCik));
    const total = rows.reduce((sum, row) => sum + row.value, 0);
    return owners.size >= thresholds.clusterMinInsiders && total >= thresholds.minTotal;
  }

  qualityMinimumCluster({ buyerCount, totalValue }: ClusterRuleInput): string | null {
    return buyerCount >= thresholds.clusterMinInsiders && totalValue >= thresholds.minTotal
      ? "officer-only discretionary cluster; history-aware matches() is required"
      : null;
  }

  qualitySingleTrade(_trade: SingleTradeRuleInput): boolean {
    return false;
  }
}
