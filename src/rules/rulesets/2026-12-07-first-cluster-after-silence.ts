import { addDays, dayDistance } from "../cluster.ts";
import type { Purchase, Ruleset, RulesetMetadata } from "../types.ts";

const thresholds = Object.freeze({
  clusterDays: 5,
  clusterMinInsiders: 2,
  minBuyCluster: 0,
  minTotal: 500_000,
  bigTrade: 500_000,
  stakeJumpPct: 0,
  dropPct: 0,
  expireDays: 5,
  singleBigEnabled: false,
});

export default class FirstClusterAfterSilence implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "First cluster after silence prototype",
    thresholds,
    description: {
      cluster: "Two or more buyers and at least $500,000 in five days, after 365 days without a two-buyer window.",
      single: "Disabled.",
    },
  };

  matches(purchase: Purchase, history: readonly Purchase[], historyStart: string): boolean {
    const windowOffset = thresholds.clusterDays - 1;
    const start = addDays(purchase.filed, -windowOffset);
    const lookback = addDays(start, -365);
    if (lookback < historyStart) return false;

    const eligible = history.filter((row) => row.issuerCik === purchase.issuerCik &&
      row.code === "P" && row.value > 0 && row.ownerCik &&
      row.filed >= lookback && row.filed <= purchase.filed);
    const current = eligible.filter((row) => row.filed >= start);
    const buyers = new Set(current.map((row) => row.ownerCik));
    const total = current.reduce((sum, row) => sum + row.value, 0);
    if (buyers.size < thresholds.clusterMinInsiders || total < thresholds.minTotal) return false;

    const prior = eligible.filter((row) => row.filed < start)
      .sort((a, b) => a.filed.localeCompare(b.filed));
    // If any pair differs in owner within five days, there is such a pair
    // adjacent in date order: a change of owner occurs somewhere between them.
    return !prior.some((row, index) => {
      const previous = prior[index - 1];
      return previous && row.ownerCik !== previous.ownerCik &&
        dayDistance(row.filed, previous.filed) <= windowOffset;
    });
  }

  // The live interface does not expose the year of issuer history.
  qualityMinimumCluster(): null { return null; }
  qualitySingleTrade(): boolean { return false; }
}
