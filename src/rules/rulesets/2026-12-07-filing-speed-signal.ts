import { formatDollars } from "../format.ts";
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
  bigTrade: 500_000,
  stakeJumpPct: 0,
  dropPct: 0,
  expireDays: 10,
  singleBigEnabled: true,
});

export default class FilingSpeedSignal implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Fast-filed large discretionary purchase prototype",
    thresholds,
    description: {
      cluster: "No cluster signal; individual purchase must be large and filed promptly.",
      single: `At least ${formatDollars(thresholds.bigTrade)}, no plan flag, and filed within two calendar days of trade.`,
    },
  };

  matches(purchase: Purchase, aggregateValue = purchase.value): boolean {
    if (purchase.code !== "P" || purchase.plan10b5_1 || aggregateValue < thresholds.bigTrade) return false;
    const lag = Math.round(
      (Date.parse(`${purchase.filed}T00:00:00Z`) - Date.parse(`${purchase.tradeDate}T00:00:00Z`)) / 86_400_000,
    );
    return lag >= 0 && lag <= 2;
  }

  qualityMinimumCluster(_cluster: ClusterRuleInput): string | null {
    return null;
  }

  qualitySingleTrade({ value }: SingleTradeRuleInput): boolean {
    return value >= thresholds.bigTrade;
  }
}
