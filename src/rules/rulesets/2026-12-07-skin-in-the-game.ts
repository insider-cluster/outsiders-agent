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
  bigTrade: 250_000,
  stakeJumpPct: 25,
  dropPct: 0,
  expireDays: 10,
  singleBigEnabled: true,
});

export default class SkinInTheGame implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Skin-in-the-game stake increase prototype",
    thresholds,
    description: {
      cluster: "No cluster signal; screen individual purchases by reported stake change.",
      single: `At least ${formatDollars(thresholds.bigTrade)}, a ${thresholds.stakeJumpPct}% reported stake increase, no plan flag, and filed within five days.`,
    },
  };

  matches(purchase: Purchase, aggregateValue = purchase.value, stakeChangePct: number | null = null): boolean {
    if (purchase.code !== "P" || purchase.plan10b5_1 || aggregateValue < thresholds.bigTrade) return false;
    if (stakeChangePct === null || !Number.isFinite(stakeChangePct) ||
      stakeChangePct < thresholds.stakeJumpPct) return false;
    const lag = Math.round(
      (Date.parse(`${purchase.filed}T00:00:00Z`) - Date.parse(`${purchase.tradeDate}T00:00:00Z`)) / 86_400_000,
    );
    return lag >= 0 && lag <= 5;
  }

  qualityMinimumCluster(_cluster: ClusterRuleInput): string | null {
    return null;
  }

  qualitySingleTrade({ value, stakeIncreasePct }: SingleTradeRuleInput): boolean {
    return value >= thresholds.bigTrade && stakeIncreasePct !== null &&
      stakeIncreasePct >= thresholds.stakeJumpPct;
  }
}
