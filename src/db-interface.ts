import type {
  AdminCounts,
  AgentDecisionInput,
  AgentDecisionRow,
  CandidateFinalization,
  CandidateInput,
  CandidateRow,
  DbStats,
  DeliveryClaim,
  DeliveryInput,
  DeliveryRow,
  EvalCohort,
  EvalRow,
  EvalResult,
  EvalSummary,
  FeedbackApplication,
  NewsRow,
  PendingFiling,
  QueuedFiling,
  WeightRow,
} from "./db-records.ts";
import type { Horizon } from "./eval/horizons.ts";
import type {
  CandidateStatus,
  CorrelationState,
  CorrelationUpdate,
  Purchase,
  ReasonCode,
  SignalEvent,
} from "./rules/types.ts";

export type Awaitable<T> = T | Promise<T>;
export type { EvalCohort } from "./db-records.ts";

export interface EvaluationScope {
  ruleset?: string;
  source?: EvalRow["source"];
}

export interface EvalFilters extends EvaluationScope {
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

/** Optional trade-date/filed window for issuer-history reads. Bounds are ISO dates (inclusive). */
export interface PurchaseHistoryBounds {
  tradeDateFrom?: string;
  tradeDateTo?: string;
  filedOnOrBefore?: string;
  /**
   * Detection fetch: with ownerCik/ownerName set, a row qualifies when its
   * tradeDate is in the cluster window [clusterWindowFrom, tradeDateTo] or it
   * belongs to the same owner with tradeDate in [tradeDateFrom, tradeDateTo].
   */
  clusterWindowFrom?: string;
  ownerCik?: string;
  ownerName?: string;
}

export interface AgentDb {
  insertPurchases(purchases: readonly Purchase[]): Awaitable<number>;
  purchasesFiledOn(day: string): Awaitable<Purchase[]>;
  allPurchasesForIssuer(issuerCik: string, bounds?: PurchaseHistoryBounds): Awaitable<Purchase[]>;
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
  hasSignal(eventId: string): Awaitable<boolean>;
  signalCount(): Awaitable<number>;
  signalsNeedingEval(limit?: number, filedBefore?: string): Awaitable<SignalEvent[]>;
  markSignalEvalChecked(eventId: string, checkedAt: string): Awaitable<void>;

  markSeenFilings(
    filings: ReadonlyArray<{ accession: string; formType?: string; filed?: string }>,
  ): Awaitable<number>;
  hasSeenFiling(accession: string): Awaitable<boolean>;
  queueLiveFilings(filings: readonly QueuedFiling[]): Awaitable<void>;
  pendingLiveFilings(limit: number): Awaitable<PendingFiling[]>;
  stageLiveFiling(accession: string, purchases: readonly Purchase[]): Awaitable<void>;
  deferLiveFiling(accession: string, errorCode: string): Awaitable<void>;

  recordDelivery(input: DeliveryInput): Awaitable<void>;
  deliveredChunks(eventId: string, channel?: string): Awaitable<number[]>;
  deliveryRows(limit?: number): Awaitable<DeliveryRow[]>;
  deliveriesForEvents(eventIds: readonly string[]): Awaitable<DeliveryRow[]>;

  upsertEvals(rows: readonly EvalRow[]): Awaitable<number>;
  evalsForEvent(eventId: string): Awaitable<EvalRow[]>;
  recentEvals(limit: number, filters?: EvalFilters): Awaitable<EvalResult[]>;
  evaluationSummary(horizon: Horizon, cohort?: EvalCohort, scope?: EvaluationScope): Awaitable<EvalSummary>;

  getState(key: string): Awaitable<CorrelationState | null>;
  upsertState(input: CorrelationUpdate): Awaitable<void>;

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

  insertCandidate(input: CandidateInput): Awaitable<boolean>;
  finalizeCandidate(input: CandidateFinalization): Awaitable<{ finalized: boolean; signalInserted: boolean }>;
  claimDelivery(eventId?: string): Awaitable<DeliveryClaim | null>;
  finishDelivery(input: { eventId: string; token: string; retryAt?: string; error?: string }): Awaitable<void>;
  getCandidate(eventId: string): Awaitable<CandidateRow | null>;
  hasCandidate(eventId: string): Awaitable<boolean>;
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
