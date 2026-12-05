/**
 * Database contract shared by the SQLite mock/test backend and the Supabase
 * Postgres production backend.
 *
 * Methods are `Awaitable` so the synchronous SQLite implementation can satisfy
 * the same interface without forcing every test to become async. Production
 * code always awaits, which also works for the SQLite values.
 */

import type {
  AdminCounts,
  AgentDecisionInput,
  AgentDecisionRow,
  CandidateRow,
  DbStats,
  DeliveryInput,
  DeliveryRow,
  EvalRow,
  EvalResult,
  EvalSummary,
  FeedbackApplication,
  NewsRow,
  WeightRow,
} from "./db.ts";
import type { Horizon } from "./eval/returns.ts";
import type {
  CandidateStatus,
  CorrelationState,
  Purchase,
  ReasonCode,
  SignalEvent,
} from "./rules/types.ts";

export type Awaitable<T> = T | Promise<T>;
export type EvalCohort = NonNullable<SignalEvent["status"]>;

export interface EvalFilters {
  horizon?: Horizon;
  offset?: number;
  cohort?: EvalCohort;
}

export interface SignalFilters {
  ticker?: string;
  kind?: string;
  query?: string;
  status?: "alert" | "watchlist";
  generatedFrom?: string;
  generatedBefore?: string;
  order?: "newest" | "oldest";
}

export interface FilingDownloadOutcome {
  accession: string;
  error: string | null;
  purchases: number;
}

export interface AgentDb {
  insertPurchases(purchases: readonly Purchase[]): Awaitable<number>;
  purchasesFiledOn(day: string): Awaitable<Purchase[]>;
  allPurchasesForIssuer(issuerCik: string): Awaitable<Purchase[]>;
  purchasesForOwner(ownerCik: string, issuerCik: string): Awaitable<Purchase[]>;
  recentPurchases(limit?: number): Awaitable<Purchase[]>;
  searchPurchases(query: string, limit?: number): Awaitable<Purchase[]>;

  insertSignal(
    event: SignalEvent,
    synthetic?: boolean,
    status?: "alert" | "watchlist",
  ): Awaitable<boolean>;
  updateSignalPayload(event: SignalEvent): Awaitable<void>;
  listSignals(
    limit?: number,
    filters?: SignalFilters,
  ): Awaitable<SignalEvent[]>;
  getSignal(eventId: string): Awaitable<SignalEvent | null>;
  signalCount(): Awaitable<number>;
  signalsNeedingEval(limit?: number, filedBefore?: string): Awaitable<SignalEvent[]>;
  markSignalEvalChecked(eventId: string, checkedAt: string): Awaitable<void>;

  markSeenFilings(
    filings: ReadonlyArray<{ accession: string; formType?: string; filed?: string }>,
  ): Awaitable<number>;
  hasSeenFiling(accession: string): Awaitable<boolean>;

  recordDelivery(input: DeliveryInput): Awaitable<void>;
  deliveredChunks(eventId: string, channel?: string): Awaitable<number[]>;
  deliveryRows(limit?: number): Awaitable<DeliveryRow[]>;
  deliveriesForEvents(eventIds: readonly string[]): Awaitable<DeliveryRow[]>;

  upsertEvals(rows: readonly EvalRow[]): Awaitable<number>;
  evalsForEvent(eventId: string): Awaitable<EvalRow[]>;
  recentEvals(limit: number, filters?: EvalFilters): Awaitable<EvalResult[]>;
  evaluationSummary(horizon: Horizon, cohort?: EvalCohort): Awaitable<EvalSummary>;

  getState(key: string): Awaitable<CorrelationState | null>;
  upsertState(input: {
    key: string;
    issuerKey: string;
    lastCount: number;
    lastTotal: number;
    lastEventId: string;
    expiresAt: string;
  }): Awaitable<void>;

  /** Opaque application state, used to resume long jobs across restarts. */
  getAppState(key: string): Awaitable<string | null>;
  setAppState(key: string, payload: string): Awaitable<void>;
  filingDownloadOutcomes(jobId: string, day: string): Awaitable<FilingDownloadOutcome[]>;
  recordFilingDownload(
    jobId: string,
    day: string,
    accession: string,
    result: { purchases: readonly Purchase[] } | { error: string },
  ): Awaitable<FilingDownloadOutcome>;

  insertCandidate(input: {
    event: SignalEvent;
    baseScore: number;
    weightedScore: number;
    reasonCodes: readonly ReasonCode[];
    accession?: string;
    tradeDate?: string;
    filed?: string;
    status?: CandidateStatus;
  }): Awaitable<boolean>;
  getCandidate(eventId: string): Awaitable<CandidateRow | null>;
  listCandidates(status?: CandidateStatus, limit?: number, query?: string): Awaitable<CandidateRow[]>;
  pendingCandidates(limit?: number, filed?: string): Awaitable<CandidateRow[]>;
  requeueSelectedCandidates(filed?: string): Awaitable<number>;
  updateCandidateStatus(eventId: string, status: CandidateStatus): Awaitable<void>;
  updateCandidateWeightedScore(eventId: string, weightedScore: number): Awaitable<void>;
  reasonCodesForEvent(eventId: string): Awaitable<ReasonCode[]>;

  insertNewsItems(
    eventId: string,
    items: ReadonlyArray<{
      title: string;
      url: string;
      source: string;
      publishedAt: string;
      relevance: number;
      reason: string;
    }>,
  ): Awaitable<number>;
  newsForEvent(eventId: string): Awaitable<NewsRow[]>;

  insertDecision(input: AgentDecisionInput): Awaitable<string>;
  listDecisions(
    limit?: number,
    filters?: { action?: string; stage?: string },
  ): Awaitable<AgentDecisionRow[]>;

  weightRows(): Awaitable<WeightRow[]>;
  weightMap(): Awaitable<Map<string, WeightRow>>;
  unappliedEvals(horizon: number): Awaitable<EvalRow[]>;
  feedbackApplied(eventId: string, horizon: number): Awaitable<boolean>;
  markFeedbackApplied(eventId: string, horizon: number): Awaitable<void>;
  applyFeedbackForEvent(input: {
    eventId: string;
    horizon: number;
    excessPct: number;
    codes: readonly ReasonCode[];
    learningRate: number;
    min: number;
    max: number;
  }): Awaitable<FeedbackApplication>;

  adminCounts(): Awaitable<AdminCounts>;
  forgetSeenFilings(accessions: readonly string[]): Awaitable<number>;

  stats(): Awaitable<DbStats>;
  storageBytes(): Awaitable<number>;
  ping(): Awaitable<boolean>;
  close(): Awaitable<void>;
}
