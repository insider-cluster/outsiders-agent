/**
 * Deterministic cluster and single-big-trade rules.
 *
 * Semantics mirror /workspace/outsiders/correlator/app/engine.py:
 * - a cluster needs N distinct insiders, each with at least one purchase above
 *   the per-insider floor, and a total above the cluster floor;
 * - a single trade needs the big-trade floor plus one of: first purchase in 12
 *   months, a personal stake jump, or a top executive role;
 * - a state key suppresses repeats until the member count grows or the state
 *   entry expires.
 *
 * The event id is a stable hash of the cluster members, ticker and window (or
 * of ticker, owner and trade date for a single trade), so restarts and retries
 * cannot mint a new id for the same signal.
 */

import { createHash } from "node:crypto";

import { DEFAULT_RULESET, RULESETS } from "./registry.ts";
import type {
  CorrelationState,
  Enrichment,
  Priority,
  Purchase,
  ReasonCode,
  RuleContext,
  RuleDecision,
  RuleOptions,
  SignalEvent,
  SignalKind,
  SignalMember,
} from "./types.ts";

const TOP_ROLES = ["ceo", "chief executive", "cfo", "chief financial", "president", "chair"];

export function money(value: number, currency = "USD"): string {
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : "";
  let text: string;
  if (value >= 1e9) {
    text = `${(value / 1e9).toFixed(1)}B`;
  } else if (value >= 1e6) {
    text = `${(value / 1e6).toFixed(1)}M`;
  } else if (value >= 1e3) {
    text = `${(value / 1e3).toFixed(0)}k`;
  } else {
    text = value.toFixed(0);
  }
  return `${symbol}${text}`.trim();
}

const alertDateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function shortDate(value: string | null | undefined): string {
  if (!value) return "";
  const day = /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0];
  if (!day) return value;
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return value;
  return alertDateFormat.format(date);
}

function percent(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
}

export function isTopRole(role: string, officerTitle = ""): boolean {
  const text = `${role} ${officerTitle}`.toLowerCase();
  return TOP_ROLES.some((word) => text.includes(word));
}

export function stakeChangeFromShares(shares: number, sharesAfter: number): number | null {
  const before = sharesAfter - shares;
  if (before <= 0) return null;
  return Math.round((shares / before) * 1000) / 10;
}

export function issuerKeyOf(purchase: Purchase): string {
  const cik = purchase.issuerCik.trim();
  if (cik) return `cik:${cik}`;
  return `name:${purchase.issuerName.trim().toLowerCase()}`;
}

export function ownerKeyOf(purchase: Purchase): string {
  const cik = purchase.ownerCik.trim();
  if (cik) return cik;
  return `name:${purchase.ownerName.trim().toLowerCase()}`;
}

export function secUrlOf(purchase: Purchase): string {
  const cik = purchase.issuerCik.trim().replace(/^0+/, "");
  const accession = purchase.accession.trim();
  if (!cik || !accession) return "";
  const compact = accession.replace(/-/g, "");
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${compact}/${accession}.txt`;
}

export function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function dayDistance(later: string, earlier: string): number {
  const a = Date.parse(`${later}T00:00:00.000Z`);
  const b = Date.parse(`${earlier}T00:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.POSITIVE_INFINITY;
  return Math.round((a - b) / 86_400_000);
}

function hash(parts: readonly string[]): string {
  return createHash("sha1").update(parts.join("|"), "utf8").digest("hex").slice(0, 32);
}

/** Stable id for a cluster: sorted members, ticker and window, nothing else. */
export function clusterEventId(ticker: string, windowDays: number, ownerCiks: readonly string[]): string {
  const members = [...new Set(ownerCiks)].sort();
  return hash(["cluster", ticker.toUpperCase(), String(windowDays), ...members]);
}

/** Stable id for a single trade: ticker, owner and trade date. */
export function singleEventId(ticker: string, ownerCik: string, tradeDate: string): string {
  return hash(["single", ticker.toUpperCase(), ownerCik || "unknown", tradeDate]);
}

function samePurchase(a: Purchase, b: Purchase): boolean {
  return (
    a.accession === b.accession &&
    a.ownerCik === b.ownerCik &&
    a.tradeDate === b.tradeDate &&
    a.code === b.code &&
    a.shares === b.shares &&
    a.price === b.price &&
    a.sharesAfter === b.sharesAfter
  );
}

function normalizedOwnerName(name: string): string {
  return name.replace(/\s+\(\+\d+\)$/, "").toLowerCase().replace(/[.,]/g, "").trim()
    .replace(/\s+/g, " ");
}

/** Require an explicit ownership link as well as matching economics. */
export function isIndirectReportOf(indirect: Purchase, direct: Purchase): boolean {
  if (indirect.ownership?.type !== "I" || direct.ownership?.type !== "D") return false;
  const holder = /^(?:held\s+)?(?:indirectly\s+)?(?:through|by)\s+(.+)$/i
    .exec(indirect.ownership.nature.trim())?.[1];
  const security = indirect.ownership.security.trim().toLowerCase();
  return Boolean(holder && security &&
    indirect.accession && direct.accession && indirect.accession !== direct.accession &&
    ownerKeyOf(indirect) !== ownerKeyOf(direct) &&
    normalizedOwnerName(holder) === normalizedOwnerName(direct.ownerName) &&
    security === direct.ownership.security.trim().toLowerCase() &&
    indirect.issuerCik === direct.issuerCik &&
    indirect.tradeDate === direct.tradeDate &&
    indirect.code === direct.code &&
    indirect.acquiredDisposed === direct.acquiredDisposed &&
    indirect.shares > 0 && indirect.shares === direct.shares &&
    indirect.price > 0 && indirect.price === direct.price &&
    indirect.sharesAfter > 0 && indirect.sharesAfter === direct.sharesAfter);
}

interface BuyerAccumulator {
  key: string;
  member: SignalMember;
  maxTradeDate: string;
}

/**
 * Who bought in the window, keeping the reference rule: an insider qualifies
 * with at least one purchase above the floor, but the displayed value sums all
 * purchases made in the window.
 */
export function selectBuyers(
  history: readonly Purchase[],
  issuerCik: string,
  endDate: string,
  days: number,
  minBuy: number,
): SignalMember[] {
  return summarizeBuyers(history, issuerCik, endDate, days, minBuy).buyers;
}

function summarizeBuyers(
  history: readonly Purchase[],
  issuerCik: string,
  endDate: string,
  days: number,
  minBuy: number,
) {
  const startDate = addDays(endDate, -days);
  const inWindow = history.filter(
    (purchase) =>
      purchase.code === "P" &&
      purchase.issuerCik === issuerCik &&
      purchase.tradeDate >= startDate &&
      purchase.tradeDate <= endDate,
  );
  const qualifyingPurchases = inWindow.filter((purchase) => purchase.value >= minBuy);
  const qualified = new Set(qualifyingPurchases.map(ownerKeyOf));

  const accumulators = new Map<string, BuyerAccumulator>();
  for (const purchase of inWindow) {
    const key = ownerKeyOf(purchase);
    if (!qualified.has(key)) continue;
    const existing = accumulators.get(key);
    if (!existing) {
      accumulators.set(key, {
        key,
        maxTradeDate: purchase.tradeDate,
        member: {
          ownerCik: purchase.ownerCik,
          ownerName: purchase.ownerName,
          role: purchase.role,
          value: purchase.value,
          lastDate: purchase.tradeDate,
          accession: purchase.accession,
        },
      });
      continue;
    }
    existing.member.value += purchase.value;
    if (
      purchase.tradeDate > existing.maxTradeDate ||
      (purchase.tradeDate === existing.maxTradeDate && purchase.accession > existing.member.accession)
    ) {
      existing.maxTradeDate = purchase.tradeDate;
      existing.member.lastDate = purchase.tradeDate;
      existing.member.ownerName = purchase.ownerName;
      existing.member.role = purchase.role;
      existing.member.accession = purchase.accession;
    }
  }

  const buyers = [...accumulators.values()]
    .map((accumulator) => ({
      ...accumulator.member,
      value: Math.round(accumulator.member.value * 100) / 100,
    }))
    .sort((a, b) => b.value - a.value || a.ownerCik.localeCompare(b.ownerCik));
  return { buyers, qualifyingPurchases };
}

export function previousBuyDate(
  history: readonly Purchase[],
  ownerCik: string,
  issuerCik: string,
  beforeDate: string,
): string | null {
  let latest: string | null = null;
  for (const purchase of history) {
    if (purchase.code !== "P") continue;
    if (purchase.issuerCik !== issuerCik) continue;
    if (ownerKeyOf(purchase) !== ownerCik) continue;
    if (purchase.tradeDate >= beforeDate) continue;
    if (latest === null || purchase.tradeDate > latest) latest = purchase.tradeDate;
  }
  return latest;
}

function scoreFor(
  total: number,
  count: number,
  top: boolean,
  jump: boolean,
  first: boolean,
  drop: boolean,
  enrichment: Enrichment | null | undefined,
): number {
  let score = 15;
  for (const threshold of [200_000, 500_000, 1_000_000]) {
    if (total >= threshold) score += 10;
  }
  if (count >= 2) score += 25 + Math.min(10, 5 * (count - 2));
  if (top) score += 15;
  if (jump) score += 10;
  if (first) score += 5;
  if (drop) score += 10;
  const marketCap = enrichment?.marketCap ?? null;
  if (marketCap !== null && marketCap < 2e9 && total >= 100_000) score += 5;
  return Math.max(0, Math.min(100, score));
}

function priorityFor(score: number): Priority {
  if (score >= 70) return "HIGH";
  if (score >= 45) return "MEDIUM";
  return "LOW";
}

export function isStateExpired(state: CorrelationState, now: Date): boolean {
  const expires = Date.parse(state.expiresAt);
  return !Number.isFinite(expires) || expires < now.getTime();
}

export function clusterQualification(
  buyerCount: number,
  totalValue: number,
  qualifyingPurchases: readonly Purchase[],
  settings: Pick<RuleOptions, "clusterMinInsiders" | "minTotal">,
  confirmation: (typeof RULESETS)[keyof typeof RULESETS]["confirmation"],
): "minimums" | "officer" | "breadth" | null {
  const meetsMinimums = buyerCount >= settings.clusterMinInsiders && totalValue >= settings.minTotal;
  if (!meetsMinimums) return null;
  if (!confirmation) return "minimums";

  if (qualifyingPurchases.some((buyer) => buyer.isOfficer)) return "officer";

  const tradeDates = new Set(qualifyingPurchases.map((buyer) => buyer.tradeDate));
  const enoughBuyers = buyerCount >= confirmation.minBuyers;
  const enoughValue = totalValue >= confirmation.minTotal;
  const enoughDates = tradeDates.size >= confirmation.minTradeDates;
  return enoughBuyers && enoughValue && enoughDates ? "breadth" : null;
}

export function qualifiesSingleTrade(
  enabled: boolean,
  isBigTrade: boolean,
  isTopRole: boolean,
  isFirstBuy: boolean,
  hasStakeJump: boolean,
  requireStakeJump: boolean,
): boolean {
  return enabled && isBigTrade && (requireStakeJump ? hasStakeJump : isTopRole || isFirstBuy || hasStakeJump);
}

/**
 * Evaluate one newly ingested purchase against the full purchase history.
 * Returns null when the purchase is not significant or is already covered by
 * an unexpired correlation state.
 */
export function evaluatePurchase(
  purchase: Purchase,
  history: readonly Purchase[],
  options: RuleOptions,
  context: RuleContext = {},
): RuleDecision | null {
  if ((purchase.market || "US").toUpperCase() !== "US") return null;
  if (!purchase.issuerCik) return null;

  const { rulesetId = DEFAULT_RULESET, ...settings } = options;
  const { confirmation } = RULESETS[rulesetId];
  const now = context.now ?? new Date();
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(purchase.tradeDate)
    ? purchase.tradeDate
    : now.toISOString().slice(0, 10);
  const batchReports = context.batchOwnershipReports ?? [];
  const reported = history.filter((candidate) => !samePurchase(candidate, purchase)).map((candidate) => {
    if (candidate.ownership) return candidate;
    const ownership = batchReports.find((report) => samePurchase(report, candidate))?.ownership;
    return ownership ? { ...candidate, ownership } : candidate;
  });
  reported.push(purchase);
  const directReports = [...reported, ...batchReports]
    .filter((report) => report.ownership?.type === "D");
  const isMirror = (report: Purchase): boolean =>
    report.ownership?.type === "I" && directReports.some((direct) => isIndirectReportOf(report, direct));
  if (isMirror(purchase)) return null;
  const all = reported.filter((report) => !isMirror(report));
  const issuerKey = issuerKeyOf(purchase);
  const issuerName = purchase.issuerName || purchase.issuerCik;
  const ticker = purchase.ticker.toUpperCase();
  const { buyers, qualifyingPurchases } = summarizeBuyers(
    all,
    purchase.issuerCik,
    endDate,
    options.clusterDays,
    options.minBuyCluster,
  );
  const count = buyers.length;
  const total = buyers.reduce((sum, member) => sum + member.value, 0);
  const qualification = clusterQualification(count, total, qualifyingPurchases, options, confirmation);
  const cluster = qualification !== null;

  const role = purchase.role || "";
  const officerTitle = purchase.officerTitle || "";
  const top = isTopRole(role, officerTitle);
  const previous =
    context.previousBuyDate !== undefined
      ? context.previousBuyDate
      : previousBuyDate(all, ownerKeyOf(purchase), purchase.issuerCik, endDate);
  const first = previous === null || dayDistance(endDate, previous) > 365;
  const jumpPct = purchase.stakeChangePct ?? stakeChangeFromShares(purchase.shares, purchase.sharesAfter);
  const jump = jumpPct !== null && jumpPct >= options.stakeJumpPct;
  const value = Number.isFinite(purchase.value) ? purchase.value : purchase.shares * purchase.price;
  const big = value >= options.bigTrade;
  const change1m = context.enrichment?.change1m ?? null;
  const drop = change1m !== null && change1m <= -options.dropPct;
  const single = qualifiesSingleTrade(options.singleBigEnabled, big, top, first, jump, Boolean(confirmation));

  if (!cluster && !single) return null;

  const kind: SignalKind = cluster ? "cluster_usa" : "single_usa";
  const stateKey = cluster
    ? `cluster:${issuerKey}`
    : `single:${issuerKey}:${ownerKeyOf(purchase)}`;

  const state = context.state;
  if (state && state.key === stateKey && !isStateExpired(state, now)) {
    if (cluster && state.lastCount >= count) return null;
    if (!cluster) return null;
  }

  const reasons: string[] = [];
  const reasonCodes: ReasonCode[] = [];
  if (cluster) {
    reasons.push(
      `cluster of ${count} insiders buying in the last ${options.clusterDays} days`,
    );
    if (qualification === "officer") {
      reasons.push("a qualifying buyer is a reported officer");
    } else if (qualification === "breadth" && confirmation) {
      reasons.push(`at least ${confirmation.minBuyers} buyers and ${money(confirmation.minTotal)} total, ` +
        `with qualifying purchases on at least ${confirmation.minTradeDates} trade dates`);
    }
    reasonCodes.push("cluster");
  } else {
    reasons.push(`single purchase of ${money(value)} by a relevant insider`);
    reasonCodes.push("single_big");
  }
  if (first) {
    reasons.push("first purchase in at least 12 months");
    reasonCodes.push("first_buy_12m");
  }
  if (jump && jumpPct !== null) {
    reasons.push(`personal stake increased ${percent(jumpPct)}`);
    reasonCodes.push("stake_jump");
  }
  if (big) {
    reasons.push(
      options.bigTrade === 1_000_000
        ? "purchase above $1 million"
        : `purchase above ${money(options.bigTrade)}`,
    );
    reasonCodes.push("big_trade");
  }
  if (top) {
    reasons.push("company leadership is buying");
    reasonCodes.push("top_role");
  }
  if (drop && change1m !== null) {
    reasons.push(`buying after a ${percent(change1m)} stock drop in the last month`);
    reasonCodes.push("price_drop");
  }

  const score = scoreFor(total, count, top, jump, first, drop, context.enrichment);
  const priority = priorityFor(score);
  const ownerCiks = buyers.map((member) => member.ownerCik || member.ownerName);
  const eventId = cluster
    ? clusterEventId(ticker, options.clusterDays, ownerCiks)
    : singleEventId(ticker, ownerKeyOf(purchase), endDate);
  const latestAccession = buyers
    .map((member) => member.accession)
    .reduce((latest, accession) => (accession > latest ? accession : latest), purchase.accession);

  const title = ticker ? `$${ticker} · ${issuerName}` : issuerName;
  const summaryLines: string[] = [];
  if (cluster) {
    summaryLines.push(
      `${count} insiders at ${issuerName} bought shares in the ${options.clusterDays} days ` +
        `through ${shortDate(endDate)}, for ${money(total)} in total.`,
    );
  } else {
    summaryLines.push(
      `${purchase.ownerName || "An insider"} bought shares of ${issuerName} for ${money(value)}.`,
    );
  }
  for (const member of buyers.slice(0, 8)) {
    summaryLines.push(
      `• ${member.ownerName} - ${member.role || "insider"}: ${money(member.value)} ` +
        `(last purchase ${shortDate(member.lastDate)})`,
    );
  }
  if (buyers.length > 8) summaryLines.push(`…and ${buyers.length - 8} more`);
  summaryLines.push(`Why it matters: ${reasons.join("; ")}`);

  const event: SignalEvent = {
    event_id: eventId,
    ruleset: { id: rulesetId, settings },
    generated_at: now.toISOString(),
    kind,
    source: "sec_form4",
    market: "US",
    currency: "USD",
    ticker,
    issuer_cik: purchase.issuerCik,
    issuer_name: issuerName,
    window_days: options.clusterDays,
    insider_count: count,
    total_value: Math.round(total * 100) / 100,
    min_insiders: options.clusterMinInsiders,
    min_total: options.minTotal,
    trigger_owner_name: purchase.ownerName,
    trigger_value: Math.round(value * 100) / 100,
    members: buyers,
    reasons,
    reason_codes: reasonCodes,
    score,
    priority,
    title,
    summary: summaryLines.join("\n"),
    accession: latestAccession,
    ...(purchase.filed ? { filing_date: purchase.filed } : {}),
    sec_url: secUrlOf(purchase),
    trade_date: endDate,
  };

  return {
    event,
    stateKey,
    issuerKey,
    count,
    total,
    expiresAt: new Date(now.getTime() + options.expireDays * 86_400_000).toISOString(),
  };
}
