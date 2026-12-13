import { dayDistance } from "../cluster.ts";
import type { Purchase, Ruleset, RulesetMetadata } from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 5,
  clusterMinInsiders: 2,
  minBuyCluster: 0,
  minTotal: 0,
  bigTrade: 250_000,
  stakeJumpPct: 5,
  dropPct: 0,
  expireDays: 5,
  singleBigEnabled: true,
});

const chiefTitle = /\bc\.?[ef]\.?o\b|\bchief\s+(?:executive|financial)\s+officer\b/i;

export default class CeoCfoLargeBuy implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "CEO/CFO large buy prototype",
    thresholds,
    description: {
      cluster: "Disabled.",
      single: "CEO or CFO purchase of $250,000 or more, at least 5% reported stake increase, no plan flag, filed within five days.",
    },
  };

  matches(purchase: Purchase): boolean {
    const priorShares = purchase.sharesAfter - purchase.shares;
    const lag = dayDistance(purchase.filed, purchase.tradeDate);
    return purchase.code === "P" && purchase.isOfficer === true &&
      chiefTitle.test(purchase.officerTitle) && purchase.plan10b5_1 === false &&
      purchase.value >= thresholds.bigTrade && priorShares > 0 &&
      purchase.shares / priorShares >= thresholds.stakeJumpPct / 100 &&
      lag >= 0 && lag <= 5;
  }

  // The live interface does not expose plan flags and filing lag together.
  qualityMinimumCluster(): null { return null; }
  qualitySingleTrade(): boolean { return false; }
}
