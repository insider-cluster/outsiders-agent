/**
 * Candidate triage and the full agent decision pipeline.
 *
 * Flow for a pending candidate:
 *   triage -> Exa query plan -> news filter -> final decision -> persistence
 *   -> alert / watchlist / silence -> return evaluation -> weight feedback.
 *
 * Every model or connector failure degrades to a deterministic fallback. The
 * candidate row is never deleted: it always reaches a terminal status that is
 * auditable in `candidates` and `agent_decisions`.
 */

import { z } from "zod";

import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { CandidateRow, AgentDecisionInput } from "../db.ts";
import type { ConnectorSet } from "../connectors/base.ts";
import type { DeliveryResult } from "../connectors/telegram.ts";
import type { LlmClient } from "./llm.ts";
import type { Logger } from "../logger.ts";
import type { SignalBus } from "../bus.ts";
import type { FetchLike } from "../http.ts";
import type { ReasonCode, SignalEvent } from "../rules/types.ts";
import {
  buildTriageSystemPrompt,
  buildTriageUserPrompt,
  buildSystemPrompt,
  buildUserPrompt,
} from "./prompt.ts";
import type { TriagePromptCandidate } from "./prompt.ts";
import { planQueries, selectRelevant } from "./news.ts";
import type { DroppedNews, QueryPlan, SelectedNews } from "./news.ts";
import { decide, PROMPT_VERSION } from "./decision.ts";
import type { DecisionAction, FinalDecision } from "./decision.ts";
import {
  applyFeedback,
  refreshPendingCandidateScores,
  scoreForCandidate,
  weightFactor,
} from "./weights.ts";
import type { FeedbackResult } from "./weights.ts";
import { evaluateSignal } from "../eval/returns.ts";

export const triageSchema = z.object({
  selected: z
    .array(
      z.object({
        candidate_id: z.string().min(1),
        expected_value: z.number().min(0).max(100),
        reason: z.string().min(1).max(300),
      }),
    )
    .max(50),
  rejected: z
    .array(
      z.object({
        candidate_id: z.string().min(1),
        reason: z.string().min(1).max(300),
      }),
    )
    .max(50),
});

export type TriageOutput = z.infer<typeof triageSchema>;

export interface TriageDeps {
  config: AppConfig;
  db: AgentDb;
  connectors: ConnectorSet;
  llm: LlmClient;
  bus: SignalBus;
  logger: Logger;
  fetchImpl?: FetchLike;
  deliver?: (event: SignalEvent) => Promise<DeliveryResult>;
}

export interface CandidateTriageDecision {
  candidateId: string;
  selected: boolean;
  expectedValue: number;
  reason: string;
}

export interface TriageStepResult {
  selected: CandidateTriageDecision[];
  rejected: CandidateTriageDecision[];
  considered: CandidateRow[];
  fallback: boolean;
}

export interface CandidateOutcome {
  eventId: string;
  ticker: string;
  baseScore: number;
  weightedScore: number;
  selected: boolean;
  triageReason: string;
  queries: string[];
  newsSelected: SelectedNews[];
  newsDropped: DroppedNews[];
  decision: FinalDecision | null;
  signalStatus: DecisionAction | null;
}

export interface TriageSummary {
  considered: number;
  selected: number;
  rejected: number;
  alerts: number;
  watchlists: number;
  silences: number;
  delivered: number;
  deliveryFailures: number;
  duplicates: number;
  evaluated: number;
  feedbackApplied: number;
  fallback: boolean;
  outcomes: CandidateOutcome[];
}

export function emptyTriageSummary(): TriageSummary {
  return {
    considered: 0,
    selected: 0,
    rejected: 0,
    alerts: 0,
    watchlists: 0,
    silences: 0,
    delivered: 0,
    deliveryFailures: 0,
    duplicates: 0,
    evaluated: 0,
    feedbackApplied: 0,
    fallback: false,
    outcomes: [],
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function modelName(llm: LlmClient): string {
  return llm.enabled ? llm.statusText : "deterministic";
}

function templateExplanation(event: SignalEvent): string {
  const roles = [...new Set(event.members.map((member) => member.role).filter(Boolean))]
    .slice(0, 3)
    .join(", ");
  const who = roles ? ` by ${roles}` : "";
  return (
    `The signal comes from ${event.insider_count} purchases reported to the SEC${who}. ` +
    "This is public data and does not include intent or non-filed information. " +
    "Check the SEC filing for the details of each transaction."
  );
}

function compactCandidate(candidate: CandidateRow): TriagePromptCandidate {
  return {
    candidate_id: candidate.eventId,
    ticker: candidate.event.ticker,
    issuer_name: candidate.event.issuer_name,
    kind: candidate.event.kind,
    base_score: candidate.baseScore,
    weighted_score: candidate.weightedScore,
    reason_codes: candidate.reasonCodes,
    insider_count: candidate.event.insider_count,
    total_value: candidate.event.total_value,
    reasons: candidate.event.reasons.slice(0, 3),
  };
}

async function recordDecision(
  db: AgentDb,
  input: Omit<AgentDecisionInput, "inputSummary" | "output"> & {
    event: SignalEvent;
    inputSummary: Record<string, unknown>;
    output: Record<string, unknown>;
  },
): Promise<void> {
  await db.insertDecision({
    eventId: input.eventId,
    stage: input.stage,
    action: input.action,
    priority: input.priority,
    confidence: input.confidence,
    rationale: input.rationale,
    model: input.model,
    promptVersion: input.promptVersion,
    fallback: input.fallback,
    inputSummary: {
      ticker: input.event.ticker,
      issuer_name: input.event.issuer_name,
      sec_url: input.event.sec_url,
      ...input.inputSummary,
    },
    output: input.output,
  });
}

/**
 * Pure triage step: choose which pending candidates deserve research. Invalid
 * or duplicate ids are ignored; if no valid model selection survives, the
 * weighted-score fallback is used.
 */
export async function runTriage(
  candidates: readonly CandidateRow[],
  deps: TriageDeps,
): Promise<TriageStepResult> {
  const { config, db, llm, logger } = deps;
  const agent = config.agent;
  const byId = new Map(candidates.map((candidate) => [candidate.eventId, candidate]));
  const rejectedReasons = new Map<string, string>();
  let fallback = false;
  let selected: CandidateTriageDecision[] = [];

  if (llm.enabled && candidates.length > 0) {
    const completion = await llm.completeJson(
      {
        system: buildTriageSystemPrompt(agent.triageTopK, agent.minScore),
        user: buildTriageUserPrompt(candidates.map(compactCandidate)),
      },
      triageSchema,
      { timeoutMs: 20_000, maxTokens: 900 },
    );
    if (!completion.value) {
      fallback = true;
      logger.warn("triage model failed, using deterministic ranking", {
        candidates: candidates.length,
        error: completion.error ?? "no_value",
      });
    } else {
      const seen = new Set<string>();
      for (const entry of completion.value.rejected) {
        if (!byId.has(entry.candidate_id) || seen.has(entry.candidate_id)) continue;
        seen.add(entry.candidate_id);
        rejectedReasons.set(entry.candidate_id, entry.reason);
      }
      const selectedIds = new Set<string>();
      for (const entry of completion.value.selected) {
        if (!byId.has(entry.candidate_id)) continue;
        if (selectedIds.has(entry.candidate_id)) continue;
        selectedIds.add(entry.candidate_id);
        selected.push({
          candidateId: entry.candidate_id,
          selected: true,
          expectedValue: Math.round(entry.expected_value),
          reason: entry.reason,
        });
      }
      selected.sort(
        (a, b) => b.expectedValue - a.expectedValue || a.candidateId.localeCompare(b.candidateId),
      );
      if (selected.length === 0) {
        fallback = true;
        logger.warn("triage model selected no valid candidate, using deterministic ranking", {
          candidates: candidates.length,
        });
      } else {
        const overflow = selected.slice(agent.triageTopK);
        selected = selected.slice(0, agent.triageTopK);
        for (const entry of overflow) {
          rejectedReasons.set(
            entry.candidateId,
            `above the cap of ${agent.triageTopK} selected candidates`,
          );
        }
        // A model rejection cannot win over a valid selection.
        for (const entry of selected) rejectedReasons.delete(entry.candidateId);
      }
    }
  } else {
    fallback = true;
  }

  if (fallback) {
    const ranked = [...candidates].sort(
      (a, b) =>
        b.weightedScore - a.weightedScore ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.eventId.localeCompare(b.eventId),
    );
    selected = [];
    for (const candidate of ranked) {
      if (selected.length >= agent.triageTopK) break;
      if (candidate.weightedScore < agent.minScore) continue;
      selected.push({
        candidateId: candidate.eventId,
        selected: true,
        expectedValue: candidate.weightedScore,
        reason: "deterministic fallback",
      });
    }
  }

  const selectedIds = new Set(selected.map((entry) => entry.candidateId));
  const rejected: CandidateTriageDecision[] = [];
  for (const candidate of candidates) {
    if (selectedIds.has(candidate.eventId)) continue;
    const reason =
      rejectedReasons.get(candidate.eventId) ??
      (fallback
        ? `deterministic fallback: not selected ` +
          `(weighted score ${candidate.weightedScore}, threshold ${agent.minScore})`
        : "not selected by triage");
    rejected.push({
      candidateId: candidate.eventId,
      selected: false,
      expectedValue: candidate.weightedScore,
      reason,
    });
  }

  const model = fallback ? "deterministic" : modelName(llm);
  for (const entry of selected) {
    const candidate = byId.get(entry.candidateId);
    if (!candidate) continue;
    await db.updateCandidateStatus(candidate.eventId, "selected");
    await recordDecision(db, {
      eventId: candidate.eventId,
      event: candidate.event,
      stage: "triage",
      action: "selected",
      priority: candidate.event.priority,
      confidence: entry.expectedValue,
      rationale: entry.reason,
      model,
      promptVersion: PROMPT_VERSION,
      fallback,
      inputSummary: {
        candidate_count: candidates.length,
        top_k: agent.triageTopK,
        min_score: agent.minScore,
        base_score: candidate.baseScore,
        weighted_score: candidate.weightedScore,
        reason_codes: candidate.reasonCodes,
      },
      output: {
        selected: true,
        expected_value: entry.expectedValue,
        reason: entry.reason,
      },
    });
  }
  for (const entry of rejected) {
    const candidate = byId.get(entry.candidateId);
    if (!candidate) continue;
    await db.updateCandidateStatus(candidate.eventId, "rejected");
    await applyState(db, candidate.event, config.rules.expireDays);
    await recordDecision(db, {
      eventId: candidate.eventId,
      event: candidate.event,
      stage: "triage",
      action: "rejected",
      priority: candidate.event.priority,
      confidence: entry.expectedValue,
      rationale: entry.reason,
      model,
      promptVersion: PROMPT_VERSION,
      fallback,
      inputSummary: {
        candidate_count: candidates.length,
        top_k: agent.triageTopK,
        min_score: agent.minScore,
        base_score: candidate.baseScore,
        weighted_score: candidate.weightedScore,
        reason_codes: candidate.reasonCodes,
      },
      output: {
        selected: false,
        reason: entry.reason,
      },
    });
  }

  logger.info("triage completed", {
    considered: candidates.length,
    selected: selected.length,
    rejected: rejected.length,
    fallback,
  });
  return { selected, rejected, considered: [...candidates], fallback };
}

function correlationStateFor(
  event: SignalEvent,
  expireDays: number,
): {
  key: string;
  issuerKey: string;
  lastCount: number;
  lastTotal: number;
  lastEventId: string;
  expiresAt: string;
} {
  const issuerKey = event.issuer_cik.trim()
    ? `cik:${event.issuer_cik.trim()}`
    : `name:${event.issuer_name.trim().toLowerCase()}`;
  const owner =
    event.members[0]?.ownerCik?.trim() ||
    `name:${event.trigger_owner_name.trim().toLowerCase()}`;
  const key = event.kind === "cluster_usa" ? `cluster:${issuerKey}` : `single:${issuerKey}:${owner}`;
  const generated = Date.parse(event.generated_at);
  const base = Number.isFinite(generated) ? generated : Date.now();
  return {
    key,
    issuerKey,
    lastCount: event.insider_count,
    lastTotal: event.total_value,
    lastEventId: event.event_id,
    expiresAt: new Date(base + expireDays * 86_400_000).toISOString(),
  };
}

async function applyState(db: AgentDb, event: SignalEvent, expireDays: number): Promise<void> {
  const state = correlationStateFor(event, event.ruleset?.settings.expireDays ?? expireDays);
  await db.upsertState({
    key: state.key,
    issuerKey: state.issuerKey,
    lastCount: state.lastCount,
    lastTotal: state.lastTotal,
    lastEventId: state.lastEventId,
    expiresAt: state.expiresAt,
  });
}

async function enrichEvent(
  event: SignalEvent,
  news: readonly SelectedNews[],
  deps: TriageDeps,
): Promise<void> {
  if (news.length > 0) {
    event.news = news.map((item) => ({
      title: item.title,
      url: item.url,
      publishedDate: item.publishedDate,
      source: item.source,
      snippet: item.snippet,
      relevance: item.relevance,
      reason: item.reason,
    }));
  }
  try {
    const similar = await deps.connectors.pinecone.findSimilar(event);
    if (similar.length > 0) event.similar = similar;
  } catch (error) {
    deps.logger.debug("similarity enrichment skipped", { error: messageOf(error) });
  }
  event.explanation =
    (deps.llm.enabled
      ? await deps.llm.explain({
          system: buildSystemPrompt(),
          user: buildUserPrompt({ event, news: event.news ?? [], similar: event.similar ?? [] }),
        })
      : null) ?? templateExplanation(event);
}

async function evaluateEvent(event: SignalEvent, deps: TriageDeps): Promise<number> {
  try {
    const rows = await evaluateSignal(event, {
      mockMode: deps.config.mockMode,
      priceApiUrl: deps.config.priceApiUrl,
      logger: deps.logger,
      fetchImpl: deps.fetchImpl,
    });
    if (rows.length === 0) return 0;
    await deps.db.upsertEvals(rows);
    return rows.length;
  } catch (error) {
    deps.logger.warn("return evaluation failed", {
      event_id: event.event_id,
      error: messageOf(error),
    });
    return 0;
  }
}

async function deliverEvent(event: SignalEvent, deps: TriageDeps): Promise<DeliveryResult> {
  if (deps.deliver) return deps.deliver(event);
  return deps.connectors.telegram.deliver(event);
}

async function processSelected(
  candidate: CandidateRow,
  triage: CandidateTriageDecision,
  deps: TriageDeps,
  summary: TriageSummary,
): Promise<void> {
  const { config, db, logger } = deps;
  const event: SignalEvent = { ...candidate.event, status: undefined };
  const outcome: CandidateOutcome = {
    eventId: candidate.eventId,
    ticker: event.ticker,
    baseScore: candidate.baseScore,
    weightedScore: candidate.weightedScore,
    selected: true,
    triageReason: triage.reason,
    queries: [],
    newsSelected: [],
    newsDropped: [],
    decision: null,
    signalStatus: null,
  };
  summary.outcomes.push(outcome);

  const queryPlan: QueryPlan = await planQueries(event, deps);
  outcome.queries = queryPlan.queries;
  const results = await deps.connectors.exa.searchQueries(queryPlan.queries);
  const newsSelection = await selectRelevant(event, results, deps);
  outcome.newsSelected = newsSelection.selected;
  outcome.newsDropped = newsSelection.dropped;
  const insertedNews = await db.insertNewsItems(
    candidate.eventId,
    newsSelection.selected.map((item) => ({
      title: item.title,
      url: item.url,
      source: item.source,
      publishedAt: item.publishedDate,
      relevance: item.relevance,
      reason: item.reason,
    })),
  );

  await recordDecision(db, {
    eventId: candidate.eventId,
    event,
    stage: "news",
    action: "news",
    priority: event.priority,
    confidence: newsSelection.selected.reduce(
      (max, item) => Math.max(max, item.relevance),
      0,
    ),
    rationale:
      `${newsSelection.selected.length} news items selected out of ${results.length} results; ` +
      `queries: ${queryPlan.queries.join(" | ")}`.slice(0, MAX_RATIONALE),
    model: modelName(deps.llm),
    promptVersion: PROMPT_VERSION,
    fallback: queryPlan.fallback || newsSelection.fallback,
    inputSummary: {
      queries: queryPlan.queries,
      results: results.length,
      base_score: candidate.baseScore,
      weighted_score: candidate.weightedScore,
      reason_codes: candidate.reasonCodes,
    },
    output: {
      queries: queryPlan.queries,
      query_fallback: queryPlan.fallback,
      selected: newsSelection.selected.map((item) => ({
        title: item.title,
        url: item.url,
        relevance: item.relevance,
        reason: item.reason,
      })),
      dropped: newsSelection.dropped,
      news_fallback: newsSelection.fallback,
      inserted: insertedNews,
    },
  });

  const weights = await db.weightMap();
  const decision = await decide(
    {
      event,
      news: newsSelection.selected,
      baseScore: candidate.baseScore,
      weightedScore: candidate.weightedScore,
      reasonCodes: candidate.reasonCodes,
      weights,
    },
    { config, llm: deps.llm, logger },
  );
  outcome.decision = decision;
  outcome.signalStatus = decision.action;

  event.status = decision.action === "alert" ? "alert" : decision.action === "watchlist" ? "watchlist" : undefined;
  if (decision.action === "alert" || decision.action === "watchlist") {
    event.priority = decision.priority;
    await enrichEvent(event, newsSelection.selected, deps);
  }

  await recordDecision(db, {
    eventId: candidate.eventId,
    event,
    stage: "final",
    action: decision.action,
    priority: decision.priority,
    confidence: decision.confidence,
    rationale: decision.rationale,
    model: decision.model,
    promptVersion: decision.promptVersion,
    fallback: decision.fallback,
    inputSummary: {
      base_score: candidate.baseScore,
      weighted_score: candidate.weightedScore,
      reason_codes: candidate.reasonCodes,
      news_count: newsSelection.selected.length,
      weights: Object.fromEntries(
        candidate.reasonCodes.map((code) => [
          code,
          weightFactor([code], weights, config.agent),
        ]),
      ),
      thresholds: {
        alert_min_confidence: config.agent.alertMinConfidence,
        watchlist_min_confidence: config.agent.watchlistMinConfidence,
        alert_score: 70,
        watchlist_score: 45,
      },
    },
    output: {
      action: decision.action,
      priority: decision.priority,
      confidence: decision.confidence,
      rationale: decision.rationale,
      fallback: decision.fallback,
      downgraded: decision.downgraded,
      original_action: decision.originalAction,
    },
  });

  if (decision.action === "alert" || decision.action === "watchlist") {
    const inserted = await db.insertSignal(event, false, decision.action);
    if (!inserted) {
      summary.duplicates += 1;
    }
    await db.updateCandidateStatus(candidate.eventId, decision.action);
    await applyState(db, event, config.rules.expireDays);
    if (decision.action === "alert") {
      summary.alerts += 1;
      deps.bus.publish(event);
      try {
        await deps.connectors.pinecone.remember(event);
      } catch (error) {
        logger.debug("memory write skipped", { error: messageOf(error) });
      }
      const delivery = await deliverEvent(event, deps);
      if (!delivery.ok && delivery.status === "failed") {
        summary.deliveryFailures += 1;
        logger.warn("alert delivery failed", {
          event_id: event.event_id,
          error: delivery.error ?? delivery.status,
        });
      } else if (delivery.ok) {
        summary.delivered += 1;
      }
    } else {
      summary.watchlists += 1;
    }
    summary.evaluated += deps.config.jobs.evalOnPoll
      ? await evaluateEvent(event, deps)
      : 0;
    logger.info("candidate decision applied", {
      event_id: candidate.eventId,
      ticker: event.ticker,
      action: decision.action,
      priority: decision.priority,
      fallback: decision.fallback,
    });
    return;
  }

  await db.updateCandidateStatus(candidate.eventId, "silence");
  await applyState(db, event, config.rules.expireDays);
  summary.silences += 1;
  logger.info("candidate silenced", {
    event_id: candidate.eventId,
    ticker: event.ticker,
    confidence: decision.confidence,
  });
}

const MAX_RATIONALE = 400;

/**
 * Drain pending candidates: triage, news, decision, persistence, delivery,
 * evaluation and weight feedback. Serialized by the caller (AgentLoop).
 */
export async function triagePending(deps: TriageDeps, filed?: string): Promise<TriageSummary> {
  const summary = emptyTriageSummary();
  if (!deps.config.agent.enabled) return summary;

  const requeued = await deps.db.requeueSelectedCandidates(filed);
  if (requeued > 0) {
    deps.logger.warn("requeued selected candidates left by a previous run", { count: requeued });
  }
  await refreshPendingCandidateScores(deps, filed);
  const candidates = await deps.db.pendingCandidates(deps.config.agent.triageMaxCandidates, filed);
  if (candidates.length === 0) {
    const feedback = await applyFeedback(deps.config.agent.feedbackHorizon, deps);
    summary.feedbackApplied = feedback.applied;
    return summary;
  }

  summary.considered = candidates.length;
  const triage = await runTriage(candidates, deps);
  summary.selected = triage.selected.length;
  summary.rejected = triage.rejected.length;
  summary.fallback = triage.fallback;

  for (const entry of triage.rejected) {
    const candidate = candidates.find((item) => item.eventId === entry.candidateId);
    if (!candidate) continue;
    summary.outcomes.push({
      eventId: candidate.eventId,
      ticker: candidate.event.ticker,
      baseScore: candidate.baseScore,
      weightedScore: candidate.weightedScore,
      selected: false,
      triageReason: entry.reason,
      queries: [],
      newsSelected: [],
      newsDropped: [],
      decision: null,
      signalStatus: null,
    });
  }

  for (const entry of triage.selected) {
    const candidate = candidates.find((item) => item.eventId === entry.candidateId);
    if (!candidate) continue;
    try {
      await processSelected(candidate, entry, deps, summary);
    } catch (error) {
      const message = messageOf(error);
      deps.logger.error("candidate pipeline failed", {
        event_id: candidate.eventId,
        error: message,
      });
      await deps.db.updateCandidateStatus(candidate.eventId, "rejected");
      await applyState(deps.db, candidate.event, deps.config.rules.expireDays);
      await recordDecision(deps.db, {
        eventId: candidate.eventId,
        event: candidate.event,
        stage: "final",
        action: "rejected",
        priority: candidate.event.priority,
        confidence: 0,
        rationale: `internal pipeline error: ${message}`.slice(0, MAX_RATIONALE),
        model: "deterministic",
        promptVersion: PROMPT_VERSION,
        fallback: true,
        inputSummary: { base_score: candidate.baseScore, weighted_score: candidate.weightedScore },
        output: { error: message },
      });
    }
  }

  const feedback: FeedbackResult = await applyFeedback(deps.config.agent.feedbackHorizon, deps);
  summary.feedbackApplied = feedback.applied;
  return summary;
}

/** Exposed for tests and the demo: current score of a pending candidate. */
export async function currentCandidateScore(
  candidate: CandidateRow,
  deps: TriageDeps,
): Promise<number> {
  return scoreForCandidate(candidate, await deps.db.weightMap(), deps.config.agent);
}

/** Re-exported for convenience in demos and tests. */
export type { FeedbackResult, ReasonCode, SignalEvent, QueryPlan, SelectedNews, DroppedNews };
