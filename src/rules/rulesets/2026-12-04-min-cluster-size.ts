import { formatDollars } from "../format.ts";
import type { ClusterRuleInput, Ruleset, RulesetMetadata, SingleTradeRuleInput } from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 5,
  minBuyCluster: 10_000,
  clusterMinInsiders: 3,
  minTotal: 500_000,
  bigTrade: 1_000_000,
  stakeJumpPct: 25,
  dropPct: 15,
  expireDays: 10,
  singleBigEnabled: true,
});

const topRoles = ["ceo", "chief executive", "cfo", "chief financial", "president", "chair"];
const firstBuyLookbackDays = 365;

export default class MinimumClusterSize implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Minimum cluster size",
    thresholds,
    description: {
      cluster: `At least ${thresholds.clusterMinInsiders} distinct buyers within ${thresholds.clusterDays} calendar days ` +
        `through the triggering trade. Each buyer must make at least one purchase worth ` +
        `${formatDollars(thresholds.minBuyCluster)}, and the cluster must total at least ${formatDollars(thresholds.minTotal)}.`,
      single: `A purchase of at least ${formatDollars(thresholds.bigTrade)}, plus a top leadership role, ` +
        `a first purchase in at least 12 months, or a stake increase of at least ${thresholds.stakeJumpPct}%.`,
    },
    singleCodePreamble: `const topRoles = ${JSON.stringify(topRoles)};\n` +
      `const firstBuyLookbackDays = ${firstBuyLookbackDays};\n\n`,
  };

  qualityMinimumCluster({ buyerCount, totalValue }: ClusterRuleInput): "minimums" | null {
    const enoughBuyers = buyerCount >= thresholds.clusterMinInsiders;
    const enoughValue = totalValue >= thresholds.minTotal;
    return enoughBuyers && enoughValue ? "minimums" : null;
  }

  qualitySingleTrade(
    { value, role, officerTitle, daysSincePreviousPurchase, stakeIncreasePct }: SingleTradeRuleInput,
  ): boolean {
    const isLargeBuy = value >= thresholds.bigTrade;
    if (!isLargeBuy) return false;
    const roleText = `${role} ${officerTitle}`.toLowerCase();
    const isLeader = topRoles.some((title) => roleText.includes(title));
    const isFirstBuy = daysSincePreviousPurchase === null || daysSincePreviousPurchase > firstBuyLookbackDays;
    const increasedStake = stakeIncreasePct !== null && stakeIncreasePct >= thresholds.stakeJumpPct;
    return isLeader || isFirstBuy || increasedStake;
  }
}
