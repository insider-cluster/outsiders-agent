import type {
  ClusterRuleInput,
  Purchase,
  Ruleset,
  RulesetMetadata,
  SingleTradeRuleInput,
} from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 5,
  minBuyCluster: 10_000,
  clusterMinInsiders: 3,
  minTotal: 500_000,
  bigTrade: 0,
  stakeJumpPct: 0,
  dropPct: 20,
  expireDays: 10,
  singleBigEnabled: true,
});

export default class PessimisticContextBuy implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Middle-band drawdown purchase prototype",
    thresholds,
    description: {
      cluster: "No cluster signal; purchase must occur following a 20–40% 60-SPY-session drawdown.",
      single: "A positive purchase at a ticker close-to-close return from -40% inclusive to -20% exclusive over 60 SPY sessions.",
    },
  };

  matches(purchase: Purchase, drawdown60Pct: number | null): boolean {
    return purchase.code === "P" && purchase.value > 0 && Boolean(purchase.ticker) &&
      drawdown60Pct !== null && drawdown60Pct >= -0.40 && drawdown60Pct < -0.20;
  }

  qualityMinimumCluster(_cluster: ClusterRuleInput): string | null {
    return null;
  }

  qualitySingleTrade({ value }: SingleTradeRuleInput): boolean {
    return value > 0;
  }
}
