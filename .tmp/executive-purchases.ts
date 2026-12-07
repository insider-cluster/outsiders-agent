import type { Purchase, Ruleset, RulesetMetadata, SingleTradeRuleInput } from "../src/rules/types.ts";

const thresholds = Object.freeze({
  clusterDays: 5,
  clusterMinInsiders: 3,
  minBuyCluster: 10_000,
  minTotal: 500_000,
  bigTrade: 100_000,
  stakeJumpPct: 25,
  dropPct: 15,
  expireDays: 10,
  singleBigEnabled: true,
});
const LEADERSHIP = /\b(?:CEO|CFO|chief executive officer|chief financial officer)\b/i;
const COMMON_EQUITY = /\b(?:common (?:stock|shares?)|ordinary shares?)\b/i;
const OTHER_SECURITY = /\b(?:warrants?|options?|units?|convertible|restricted stock units?)\b/i;
const MAX_FILING_LAG = 4 * 86_400_000;

export default class ExecutivePurchases implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Discretionary CEO/CFO purchases",
    thresholds,
    description: {
      cluster: "Not used.",
      single: "A reported CEO or CFO acquires at least $100,000 in directly held common shares, " +
        "without a reported 10b5-1 plan, and discloses the trade within four calendar days.",
    },
  };

  qualityMinimumCluster(): null {
    return null;
  }

  qualitySingleTrade({ value, purchase }: SingleTradeRuleInput & { purchase?: Purchase }): boolean {
    if (!purchase?.isOfficer || !Number.isFinite(value) || value < thresholds.bigTrade || purchase.code !== "P" ||
      purchase.acquiredDisposed !== "A" || purchase.plan10b5_1 || purchase.ownership?.type !== "D") return false;
    const { security } = purchase.ownership;
    if (!LEADERSHIP.test(purchase.officerTitle) || !COMMON_EQUITY.test(security) || OTHER_SECURITY.test(security)) {
      return false;
    }
    const lag = Date.parse(purchase.filed) - Date.parse(purchase.tradeDate);
    return lag >= 0 && lag <= MAX_FILING_LAG;
  }
}
