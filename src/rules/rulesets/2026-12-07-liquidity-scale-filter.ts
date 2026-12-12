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
  bigTrade: 0,
  stakeJumpPct: 0,
  dropPct: 0,
  expireDays: 10,
  singleBigEnabled: true,
});

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export default class LiquidityScaleFilter implements Ruleset {
  readonly metadata: RulesetMetadata = {
    label: "Insider-relative size and scale-proxy prototype",
    thresholds,
    description: {
      cluster: "No cluster signal; screen individual purchase size against issuer history.",
      single: `At least 3× the issuer's median prior purchase value and proxy scale of ${formatDollars(250_000_000)}.`,
    },
  };

  matches(purchase: Purchase, visibleHistory: readonly Purchase[], aggregateValue = purchase.value): boolean {
    if (purchase.code !== "P" || !purchase.issuerCik || !purchase.price ||
      !purchase.sharesAfter || purchase.price * purchase.sharesAfter < 250_000_000) return false;
    const previous = visibleHistory.filter((row) =>
      row.issuerCik === purchase.issuerCik && row.code === "P" &&
      row.filed < purchase.filed && row.tradeDate < purchase.tradeDate && row.value > 0
    );
    const baseline = median(previous.map((row) => row.value));
    return previous.length >= 5 && baseline !== null && aggregateValue >= 3 * baseline;
  }

  qualityMinimumCluster(_cluster: ClusterRuleInput): string | null {
    return null;
  }

  qualitySingleTrade({ value }: SingleTradeRuleInput): boolean {
    return value > 0;
  }
}
