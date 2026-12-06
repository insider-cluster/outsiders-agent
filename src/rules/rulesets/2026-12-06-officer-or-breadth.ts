import { formatDollars, money } from "../format.ts";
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

const breadthMinimums = { minBuyers: 4, minTotal: 1_000_000, minTradeDates: 2 };

export default class OfficerOrBreadth implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Officer or broader buying",
    thresholds,
    description: {
      cluster: `At least ${thresholds.clusterMinInsiders} distinct buyers within ${thresholds.clusterDays} calendar days ` +
        `through the triggering trade. Each buyer must make at least one purchase worth ` +
        `${formatDollars(thresholds.minBuyCluster)}, and the cluster must total at least ${formatDollars(thresholds.minTotal)}. ` +
        `Also requires a qualifying Form 4 officer, or at least ${breadthMinimums.minBuyers} buyers and ` +
        `${formatDollars(breadthMinimums.minTotal)} total, with qualifying purchases on at least ` +
        `${breadthMinimums.minTradeDates} distinct trade dates.`,
      single: `A purchase of at least ${formatDollars(thresholds.bigTrade)} and a stake increase of at least ${thresholds.stakeJumpPct}%.`,
    },
    clusterCodePreamble: `const breadthMinimums = ${JSON.stringify(breadthMinimums, null, 2)};\n\n`,
    clusterReasons: {
      officer: "a qualifying buyer is a reported officer",
      breadth: `at least ${breadthMinimums.minBuyers} buyers and ${money(breadthMinimums.minTotal)} total, ` +
        `with qualifying purchases on at least ${breadthMinimums.minTradeDates} trade dates`,
    },
  };

  qualityMinimumCluster(
    { buyerCount, totalValue, qualifyingPurchases }: ClusterRuleInput,
  ): "officer" | "breadth" | null {
    const meetsMinimums = buyerCount >= thresholds.clusterMinInsiders && totalValue >= thresholds.minTotal;
    if (!meetsMinimums) return null;
    if (qualifyingPurchases.some((buyer) => buyer.isOfficer)) return "officer";

    const tradeDates = new Set(qualifyingPurchases.map((buyer) => buyer.tradeDate));
    const enoughBuyers = buyerCount >= breadthMinimums.minBuyers;
    const enoughValue = totalValue >= breadthMinimums.minTotal;
    const enoughDates = tradeDates.size >= breadthMinimums.minTradeDates;
    return enoughBuyers && enoughValue && enoughDates ? "breadth" : null;
  }

  qualitySingleTrade({ value, stakeIncreasePct }: SingleTradeRuleInput): boolean {
    const isLargeBuy = value >= thresholds.bigTrade;
    const increasedStake = stakeIncreasePct !== null && stakeIncreasePct >= thresholds.stakeJumpPct;
    return isLargeBuy && increasedStake;
  }
}
