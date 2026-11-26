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
    text = `${(value / 1e9).toFixed(1)} mld`;
  } else if (value >= 1e6) {
    text = `${(value / 1e6).toFixed(1)} mln`;
  } else if (value >= 1e3) {
    text = `${(value / 1e3).toFixed(0)}k`;
  } else {
    text = value.toFixed(0);
  }
  return `${text.replace(".", ",")} ${symbol}`.trim();
}

export function italianDate(value: string | null | undefined): string {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return value;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function percent(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(1).replace(".", ",")}%`;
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

function withPurchase(history: readonly Purchase[], purchase: Purchase): Purchase[] {
  if (history.some((candidate) => samePurchase(candidate, purchase))) return [...history];
  return [...history, purchase];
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
  const startDate = addDays(endDate, -days);
  const inWindow = history.filter(
    (purchase) =>
      purchase.code === "P" &&
      purchase.issuerCik === issuerCik &&
      purchase.tradeDate >= startDate &&
      purchase.tradeDate <= endDate,
  );
  const qualified = new Set(
    inWindow.filter((purchase) => purchase.value >= minBuy).map((purchase) => ownerKeyOf(purchase)),
  );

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

  return [...accumulators.values()]
    .map((accumulator) => ({
      ...accumulator.member,
      value: Math.round(accumulator.member.value * 100) / 100,
    }))
    .sort((a, b) => b.value - a.value || a.ownerCik.localeCompare(b.ownerCik));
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
  if (score >= 70) return "ALTA";
  if (score >= 45) return "MEDIA";
  return "BASSA";
}

export function isStateExpired(state: CorrelationState, now: Date): boolean {
  const expires = Date.parse(state.expiresAt);
  return !Number.isFinite(expires) || expires < now.getTime();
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

  const now = context.now ?? new Date();
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(purchase.tradeDate)
    ? purchase.tradeDate
    : now.toISOString().slice(0, 10);
  const all = withPurchase(history, purchase);
  const issuerKey = issuerKeyOf(purchase);
  const issuerName = purchase.issuerName || purchase.issuerCik;
  const ticker = purchase.ticker.toUpperCase();
  const buyers = selectBuyers(
    all,
    purchase.issuerCik,
    endDate,
    options.clusterDays,
    options.minBuyCluster,
  );
  const count = buyers.length;
  const total = buyers.reduce((sum, member) => sum + member.value, 0);
  const cluster = count >= options.clusterMinInsiders && total >= options.minTotal;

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
  const single = options.singleBigEnabled && big && (top || first || jump);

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
      `cluster di ${count} insider in acquisto negli ultimi ${options.clusterDays} giorni`,
    );
    reasonCodes.push("cluster");
  } else {
    reasons.push(`acquisto singolo da ${money(value)} di un insider rilevante`);
    reasonCodes.push("single_big");
  }
  if (first) {
    reasons.push("primo acquisto da almeno 12 mesi");
    reasonCodes.push("first_buy_12m");
  }
  if (jump && jumpPct !== null) {
    reasons.push(`quota personale aumentata ${percent(jumpPct)}`);
    reasonCodes.push("stake_jump");
  }
  if (big) {
    reasons.push(
      options.bigTrade === 1_000_000
        ? "acquisto oltre 1 milione di dollari"
        : `acquisto oltre ${money(options.bigTrade)}`,
    );
    reasonCodes.push("big_trade");
  }
  if (top) {
    reasons.push("compra il vertice dell'azienda");
    reasonCodes.push("top_role");
  }
  if (drop && change1m !== null) {
    reasons.push(`compra dopo un calo del titolo ${percent(change1m)} nell'ultimo mese`);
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
      `${count} insider di ${issuerName} hanno comprato azioni nei ${options.clusterDays} giorni ` +
        `fino al ${italianDate(endDate)}, per ${money(total)} in totale.`,
    );
  } else {
    summaryLines.push(
      `${purchase.ownerName || "Un insider"} ha comprato azioni di ${issuerName} per ${money(value)}.`,
    );
  }
  for (const member of buyers.slice(0, 8)) {
    summaryLines.push(
      `• ${member.ownerName} - ${member.role || "insider"}: ${money(member.value)} ` +
        `(ultimo acquisto ${italianDate(member.lastDate)})`,
    );
  }
  if (buyers.length > 8) summaryLines.push(`…e altri ${buyers.length - 8}`);
  summaryLines.push(`Perché conta: ${reasons.join("; ")}`);

  const event: SignalEvent = {
    event_id: eventId,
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
    sec_url: secUrlOf(purchase),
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
