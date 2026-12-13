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
  stakeJumpPct: 0,
  dropPct: 0,
  expireDays: 10,
  singleBigEnabled: true,
});

function day(value: string, offset: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export default class PureFirstTimeOfficerBuy implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Pure first-time officer/director purchase prototype",
    thresholds,
    description: {
      cluster: "No cluster signal; single officer or director purchase after an observable 12-month issuer quiet period.",
      single: `At least ${formatDollars(thresholds.bigTrade)} after a 365-day observable issuer purchase absence, no plan flag, and filed within three days.`,
    },
  };

  matches(
    purchase: Purchase,
    visibleHistory: readonly Purchase[],
    aggregateValue = purchase.value,
    observableHistoryStart = "2023-01-03",
  ): boolean {
    if (purchase.code !== "P" || !purchase.issuerCik || !purchase.ownerCik ||
      !(purchase.isOfficer || purchase.isDirector) || purchase.plan10b5_1 ||
      aggregateValue < thresholds.bigTrade) return false;
    const filingLag = Math.round(
      (Date.parse(`${purchase.filed}T00:00:00Z`) - Date.parse(`${purchase.tradeDate}T00:00:00Z`)) / 86_400_000,
    );
    if (filingLag < 0 || filingLag > 3) return false;
    const earliest = day(purchase.tradeDate, -365);
    if (earliest < observableHistoryStart) return false;
    const hasPriorBuy = visibleHistory.some((row) =>
      row.issuerCik === purchase.issuerCik && row.code === "P" &&
      row.filed < purchase.filed && row.tradeDate < purchase.tradeDate &&
      row.tradeDate >= earliest
    );
    return !hasPriorBuy;
  }

  qualityMinimumCluster(_cluster: ClusterRuleInput): string | null {
    return null;
  }

  qualitySingleTrade({ value, role, officerTitle }: SingleTradeRuleInput): boolean {
    const text = `${role} ${officerTitle}`.toLowerCase();
    return value >= thresholds.bigTrade && /(officer|director)/.test(text);
  }
}
