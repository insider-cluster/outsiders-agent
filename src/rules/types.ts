/**
 * Shared domain types for normalized SEC transactions and published signals.
 *
 * Field names follow the existing correlator payload where possible, so the
 * Telegram formatter and the reference services stay conceptually aligned.
 */

export type SignalKind = "cluster_usa" | "single_usa";
export type Priority = "HIGH" | "MEDIUM" | "LOW";

/**
 * Map legacy Italian priority values to the current English enum. Rows written
 * before the translation may still carry the old labels.
 */
export function normalizePriority(value: string): Priority {
  switch (value) {
    case "ALTA":
      return "HIGH";
    case "MEDIA":
      return "MEDIUM";
    case "BASSA":
      return "LOW";
    default:
      return value as Priority;
  }
}

/**
 * Stable reason codes used for transparent weighting. The human-readable
 * reason strings shown to users stay unchanged: these codes are an internal index.
 */
export const REASON_CODES = [
  "cluster",
  "single_big",
  "top_role",
  "first_buy_12m",
  "stake_jump",
  "price_drop",
  "big_trade",
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];

export type CandidateStatus =
  | "pending"
  | "selected"
  | "rejected"
  | "alert"
  | "watchlist"
  | "silence";

/** A single non-derivative Form 4 line, normalized to one row. */
export interface Purchase {
  accession: string;
  filed: string;
  issuerCik: string;
  issuerName: string;
  ticker: string;
  ownerCik: string;
  ownerName: string;
  role: string;
  officerTitle: string;
  isDirector: boolean;
  isOfficer: boolean;
  isTenPercent: boolean;
  tradeDate: string;
  code: string;
  shares: number;
  price: number;
  acquiredDisposed: string;
  sharesAfter: number;
  ownership?: {
    type: "D" | "I";
    nature: string;
    security: string;
  };
  plan10b5_1: boolean;
  market: string;
  value: number;
  stakeChangePct: number | null;
}

export interface SignalMember {
  ownerCik: string;
  ownerName: string;
  role: string;
  value: number;
  lastDate: string;
  accession: string;
}

export interface NewsItem {
  title: string;
  url: string;
  publishedDate: string;
  source: string;
  snippet?: string;
  relevance?: number;
  reason?: string;
}

export interface SimilarSignal {
  eventId: string;
  ticker: string;
  score: number;
  generatedAt: string;
}

export interface SignalEvent {
  event_id: string;
  generated_at: string;
  kind: SignalKind;
  source: "sec_form4";
  market: "US";
  currency: "USD";
  ticker: string;
  issuer_cik: string;
  issuer_name: string;
  window_days: number;
  insider_count: number;
  total_value: number;
  min_insiders: number;
  min_total: number;
  trigger_owner_name: string;
  trigger_value: number;
  members: SignalMember[];
  reasons: string[];
  reason_codes?: ReasonCode[];
  score: number;
  priority: Priority;
  title: string;
  summary: string;
  explanation?: string;
  news?: NewsItem[];
  similar?: SimilarSignal[];
  accession: string;
  /** SEC filing date of the Form 4 that triggered this signal (YYYY-MM-DD). */
  filing_date?: string;
  sec_url: string;
  /** Latest trade date covered by the signal (YYYY-MM-DD). */
  trade_date?: string;
  synthetic?: boolean;
  delivered?: boolean;
  /** Final decision for agent-created signals; legacy signals are `alert`. */
  status?: "alert" | "watchlist";
  ruleset?: { id: string; settings: RuleSettings };
}

/**
 * Trade date shown to operators and in Telegram. New events carry it
 * explicitly; older payloads fall back to the latest member purchase.
 */
export function latestTradeDate(event: SignalEvent): string {
  if (event.trade_date) return event.trade_date;
  let latest = "";
  for (const member of event.members) {
    if (member.lastDate > latest) latest = member.lastDate;
  }
  return latest;
}

export interface RuleSettings {
  clusterDays: number;
  clusterMinInsiders: number;
  minBuyCluster: number;
  minTotal: number;
  bigTrade: number;
  stakeJumpPct: number;
  dropPct: number;
  expireDays: number;
  singleBigEnabled: boolean;
}

export interface ClusterRuleInput {
  buyerCount: number;
  totalValue: number;
  qualifyingPurchases: readonly Purchase[];
}

export interface RulesetMetadata {
  label: string;
  thresholds: Readonly<RuleSettings>;
  description: { cluster: string; single: string };
  clusterCodePreamble?: string;
  singleCodePreamble?: string;
  clusterReasons?: Readonly<Record<string, string>>;
}

export interface Ruleset {
  readonly metadata: RulesetMetadata;
  qualityMinimumCluster(cluster: ClusterRuleInput): string | null;
  qualitySingleTrade(trade: SingleTradeRuleInput): boolean;
}

export interface SingleTradeRuleInput {
  value: number;
  stakeIncreasePct: number | null;
  role: string;
  officerTitle: string;
  daysSincePreviousPurchase: number | null;
}

export interface Enrichment {
  marketCap?: number | null;
  change1m?: number | null;
}

export interface CorrelationState {
  key: string;
  lastCount: number;
  lastTotal: number;
  lastEventId: string;
  expiresAt: string;
}

export interface CorrelationUpdate extends CorrelationState {
  issuerKey: string;
}

export interface RuleContext {
  now?: Date;
  state?: CorrelationState | null;
  previousBuyDate?: string | null;
  /** Filings with ownership details that may not have been persisted yet. */
  batchOwnershipReports?: readonly Purchase[];
  enrichment?: Enrichment | null;
}

export interface RuleDecision {
  event: SignalEvent;
  stateKey: string;
  issuerKey: string;
  count: number;
  total: number;
  expiresAt: string;
}
