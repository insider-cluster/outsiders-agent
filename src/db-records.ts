import type { CandidateStatus, CorrelationUpdate, Purchase, ReasonCode, SignalEvent } from "./rules/types.ts";

export type EvalCohort = NonNullable<SignalEvent["status"]>;

export interface QueuedFiling {
  accession: string;
  cik: string;
  filed: string;
  form: string;
}

export interface PendingFiling extends QueuedFiling {
  downloadedPurchases: Purchase[] | null;
}

export interface DeliveryInput {
  eventId: string;
  channel: string;
  chunkIndex: number;
  status: "sent" | "mock" | "failed" | "skipped";
  messageId?: string | null;
  error?: string | null;
}

export interface EvalRow {
  filingDate?: string;
  eventId: string;
  ticker: string;
  horizon: number;
  entryDate: string;
  entryPrice: number;
  returnPct: number | null;
  spyReturnPct: number | null;
  excessPct: number | null;
  source: "yahoo" | "synthetic";
  evaluatedAt: string;
}

export interface EvalSummary {
  total: number;
  comparable: number;
  avgReturn: number | null;
  avgExcess: number | null;
}

export interface EvalResult extends EvalRow {
  status: EvalCohort | null;
  rulesetId?: string;
}

export interface DbStats {
  signals: number;
  purchases: number;
  seenFilings: number;
  deliveredSignals: number;
  evals: number;
  candidates: number;
  pendingCandidates: number;
  decisions: number;
  lastSignalAt: string | null;
  pendingFilings: number;
  pendingDeliveries: number;
  failedDeliveries: number;
}

export interface DeliveryRow {
  eventId: string;
  channel: string;
  chunkIndex: number;
  status: DeliveryInput["status"];
  messageId: string | null;
  attempts: number;
  lastError: string | null;
  updatedAt: string;
}

export interface AdminCounts {
  candidates: Record<string, number>;
  decisions: Record<string, number>;
  deliveries: Record<string, number>;
  signals: Record<string, number>;
  purchases: number;
  purchasesLast7d: number;
  lastPurchaseTradeDate: string | null;
  lastCandidateAt: string | null;
  lastDecisionAt: string | null;
}

export interface CandidateRow {
  eventId: string;
  event: SignalEvent;
  baseScore: number;
  weightedScore: number;
  reasonCodes: ReasonCode[];
  accession: string;
  tradeDate: string;
  filed: string;
  createdAt: string;
  status: CandidateStatus;
  updatedAt: string;
  correlation?: CorrelationUpdate;
  deliveryPolicy?: "send" | "skip";
}

export interface CandidateInput {
  event: SignalEvent;
  baseScore: number;
  weightedScore: number;
  reasonCodes: readonly ReasonCode[];
  accession?: string;
  tradeDate?: string;
  filed?: string;
  status?: CandidateStatus;
  correlation?: CorrelationUpdate;
  deliveryPolicy?: CandidateRow["deliveryPolicy"];
}

export interface CandidateFinalization {
  eventId: string;
  status: "alert" | "watchlist" | "rejected" | "silence";
  correlation: CorrelationUpdate;
  decision?: AgentDecisionInput;
  event?: SignalEvent;
  candidate?: CandidateInput;
  delivery?: { send: boolean; chunks?: readonly string[] };
}

export interface DeliveryClaim {
  event: SignalEvent;
  token: string;
  send: boolean;
  attempts: number;
  chunks?: readonly string[];
}

export interface NewsRow {
  eventId: string;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  relevance: number;
  reason: string;
  createdAt: string;
}

export interface WeightRow {
  code: string;
  value: number;
  samples: number;
  updatedAt: string;
}

export interface WeightChange {
  code: string;
  oldValue: number;
  newValue: number;
  samples: number;
}

export interface FeedbackApplication {
  applied: boolean;
  changes: WeightChange[];
}

export interface AgentDecisionInput {
  eventId: string;
  stage: "triage" | "news" | "final";
  action: string;
  priority: string;
  confidence: number;
  rationale: string;
  model: string;
  promptVersion: string;
  fallback: boolean;
  inputSummary: Record<string, unknown>;
  output: Record<string, unknown>;
}

export interface AgentDecisionRow extends AgentDecisionInput {
  decisionId: string;
  createdAt: string;
  ticker: string;
  secUrl: string;
}
