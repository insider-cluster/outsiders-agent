/**
 * The agent loop.
 *
 * Pipeline for every new purchase:
 *   rules -> correlation state -> enrichment -> explanation -> persistence ->
 *   Telegram delivery -> return evaluation.
 *
 * Every optional stage degrades to a no-op. Telegram is retried with backoff,
 * but a delivery failure never removes the signal from SQLite or the status
 * page. The loop also owns the real-mode scheduler and skips overlapping runs.
 */

import type { AppConfig } from "../config.ts";
import type { RulesetId } from "../rules/registry.ts";
import type { AgentDb } from "../db-interface.ts";
import type { ConnectorSet } from "../connectors/base.ts";
import type { DeliveryResult } from "../connectors/telegram.ts";
import type { LlmClient } from "./llm.ts";
import type { SecClient } from "../edgar/client.ts";
import { downloadDateRange, type DownloadProgress } from "../edgar/download.ts";
import type { FetchLike } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { SignalBus } from "../bus.ts";
import { buildSystemPrompt, buildUserPrompt } from "./prompt.ts";
import { evaluateSignal, HORIZONS, lastCompletedMarketDay, loadEvaluationBenchmark, type PriceBar } from "../eval/returns.ts";
import { emptyTriageSummary, triagePending } from "./triage.ts";
import type { TriageSummary } from "./triage.ts";
import { applyFeedback, weightFactor, weightedScore } from "./weights.ts";
import {
  evaluatePurchase,
  isIndirectReportOf,
  issuerKeyOf,
  ownerKeyOf,
  secUrlOf,
  singleEventId,
} from "../rules/cluster.ts";
import { isPurchaseRecord } from "../edgar/form4.ts";
import type { Enrichment, Purchase, RuleDecision, SignalEvent } from "../rules/types.ts";
import { PriceEnricher } from "../market/prices.ts";
import type { PriceSnapshot } from "../market/prices.ts";

export interface AgentDeps {
  config: AppConfig;
  db: AgentDb;
  connectors: ConnectorSet;
  llm: LlmClient;
  bus: SignalBus;
  logger: Logger;
  edgar?: SecClient | null;
  fetchImpl?: FetchLike;
}

export interface RunSummary {
  skipped: boolean;
  purchases: number;
  newCandidates: number;
  newSignals: number;
  duplicates: number;
  delivered: number;
  deliveryFailures: number;
  evaluated: number;
  triaged: number;
  feedbackApplied: number;
  errors: string[];
}

export interface ProcessOptions {
  synthetic?: boolean;
  /** false records a skipped delivery instead of calling Telegram. */
  deliver?: boolean;
  /** Reanalyze stored purchases and limit triage to this SEC filing date. */
  storedFilingDay?: string;
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  interval_seconds: number;
  last_run_at: string | null;
  /** Optional for embedders that build a scheduler stub in tests. */
  last_poll_at?: string | null;
  polls: number;
  last_error: string | null;
  edgar_configured?: boolean;
  mock_mode?: boolean;
  last_summary?: RunSummary | null;
}

export type BackfillMode = "replay" | "download" | "analysis";

export interface BackfillOptions {
  mode?: BackfillMode;
  from: string;
  to: string;
  maxDocumentsPerDay: number;
  force?: boolean;
  deliver?: boolean;
  download?: { id: string; retryDays?: readonly string[] };
}

export interface BackfillDay {
  day: string;
  index_rows: number;
  form4_filings: number;
  documents: number;
  /** Documents that failed after retries; the rest of the day continues. */
  document_errors: number;
  purchases: number;
  new_candidates: number;
  new_signals: number;
  duplicates: number;
  delivered: number;
  skipped: boolean;
  error: string | null;
  /** Wall-clock breakdown for the day, in milliseconds. */
  index_ms: number;
  documents_ms: number;
  pipeline_ms: number;
  total_ms: number;
}

export interface BackfillProgress {
  totalDays: number;
  completedDays: number;
  currentDay: string | null;
  result: BackfillDay | null;
}

export interface BackfillResult {
  from: string;
  to: string;
  days: BackfillDay[];
  totals: RunSummary;
  cancelled: boolean;
  started_at: string;
  finished_at: string;
}

export interface BackfillHooks {
  /** May return a promise: the loop waits before starting the next day. */
  onProgress?: (progress: BackfillProgress) => void | Promise<void>;
  isCancelled?: () => boolean;
  signal?: AbortSignal;
  onDocuments?: (progress: DownloadProgress[]) => void;
}

function emptySummary(skipped = false): RunSummary {
  return {
    skipped,
    purchases: 0,
    newCandidates: 0,
    newSignals: 0,
    duplicates: 0,
    delivered: 0,
    deliveryFailures: 0,
    evaluated: 0,
    triaged: 0,
    feedbackApplied: 0,
    errors: [],
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealIsoDay(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** Inclusive UTC day list for a validated YYYY-MM-DD range. */
export function enumerateCaptureDays(from: string, to: string): string[] {
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) return [];
  if (!isRealIsoDay(from) || !isRealIsoDay(to)) return [];
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
  const days: string[] = [];
  for (let cursor = start; cursor <= end; cursor += 86_400_000) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

function mergeSummary(target: RunSummary, source: RunSummary): void {
  target.purchases += source.purchases;
  target.newCandidates += source.newCandidates;
  target.newSignals += source.newSignals;
  target.duplicates += source.duplicates;
  target.delivered += source.delivered;
  target.deliveryFailures += source.deliveryFailures;
  target.evaluated += source.evaluated;
  target.triaged += source.triaged;
  target.feedbackApplied += source.feedbackApplied;
  target.errors.push(...source.errors);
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AgentLoop {
  private readonly config: AppConfig;
  private readonly db: AgentDb;
  private readonly connectors: ConnectorSet;
  private readonly llm: LlmClient;
  private readonly bus: SignalBus;
  private readonly logger: Logger;
  private readonly edgar: SecClient | null;
  private readonly fetchImpl: FetchLike;
  private readonly prices: PriceEnricher;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private lastRunAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastSummary: RunSummary | null = null;
  private lastError: string | null = null;
  private polls = 0;

  constructor(deps: AgentDeps) {
    this.config = deps.config;
    this.db = deps.db;
    this.connectors = deps.connectors;
    this.llm = deps.llm;
    this.bus = deps.bus;
    this.logger = deps.logger.child("agent");
    this.edgar = deps.edgar ?? null;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.prices = new PriceEnricher({
      priceApiUrl: this.config.mockMode || !this.config.prices.enabled ? "" : this.config.priceApiUrl,
      logger: this.logger,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.config.prices.timeoutMs,
      cacheTtlMs: this.config.prices.cacheTtlSeconds * 1000,
      lookbackDays: this.config.prices.lookbackDays,
    });
  }

  priceStatus(): PriceSnapshot {
    return this.prices.snapshot();
  }

  schedulerStatus(): SchedulerStatus {
    return {
      enabled: this.timer !== null,
      running: this.running,
      interval_seconds: this.config.pollIntervalSeconds,
      last_run_at: this.lastRunAt,
      last_poll_at: this.lastPollAt,
      polls: this.polls,
      last_error: this.lastError,
      edgar_configured: this.edgar !== null,
      mock_mode: this.config.mockMode,
      last_summary: this.lastSummary,
    };
  }

  start(intervalMs = this.config.pollIntervalSeconds * 1000): void {
    if (this.config.mockMode) {
      this.logger.info("scheduler disabled in mock mode");
      return;
    }
    if (!this.config.jobs.schedulerEnabled) {
      this.logger.info("scheduler disabled by SCHEDULER_ENABLED=false");
      return;
    }
    if (this.timer) return;
    this.logger.info("scheduler started", { interval_seconds: Math.round(intervalMs / 1000) });
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.running) {
      this.logger.warn("poll skipped, previous run still active");
      return;
    }
    this.polls += 1;
    try {
      const summary = await this.runPoll();
      this.lastSummary = summary;
      if (summary.errors.length > 0) {
        this.logger.warn("poll finished with errors", { errors: summary.errors });
      }
    } catch (error) {
      this.lastError = messageOf(error);
      this.logger.error("poll failed", { error: this.lastError });
    } finally {
      this.lastPollAt = new Date().toISOString();
    }
  }

  async runPoll(): Promise<RunSummary> {
    if (this.running) return emptySummary(true);
    if (this.config.mockMode) {
      this.logger.debug("poll skipped in mock mode");
      const summary = emptySummary(true);
      this.lastSummary = summary;
      return summary;
    }
    if (!this.edgar) {
      const message = "EDGAR client is not configured";
      this.lastError = message;
      this.logger.error(message);
      const summary = { ...emptySummary(), errors: [message] };
      this.lastSummary = summary;
      return summary;
    }
    try {
      // Drain candidates left pending by a previous cycle before fetching new
      // filings, so old work never starves behind a busy EDGAR batch.
      if (this.config.agent.enabled) {
        try {
          await this.triagePending();
        } catch (error) {
          this.logger.error("initial triage drain failed", { error: messageOf(error) });
        }
      }
      const purchases = await this.edgar.pollLatest(
        this.config.jobs.edgarMaxDocumentsPerPoll,
        this.config.jobs.edgarMaxPages,
      );
      return await this.processPurchases(purchases);
    } catch (error) {
      const message = messageOf(error);
      this.lastError = message;
      this.logger.error("EDGAR poll failed", { error: message });
      return { ...emptySummary(), errors: [message] };
    }
  }

  /**
   * Process a batch of normalized transactions. The method is serialized: a
   * concurrent call returns a skipped summary instead of racing SQLite state.
   */
  async processPurchases(
    purchases: readonly Purchase[],
    options: ProcessOptions = {},
  ): Promise<RunSummary> {
    if (this.running) {
      this.logger.warn("batch skipped, agent loop is already running");
      return emptySummary(true);
    }
    this.running = true;
    try {
      return await this.processBatch(purchases, options, this.config.rules.rulesetId);
    } finally {
      this.running = false;
      this.lastRunAt = new Date().toISOString();
    }
  }

  /**
   * Run one historical operation over an inclusive range under the agent lock.
   * The legacy replay combines download and analysis for existing callers.
   */
  async runBackfill(
    options: BackfillOptions,
    hooks: BackfillHooks = {},
  ): Promise<BackfillResult> {
    const mode = options.mode ?? "replay";
    if (this.config.mockMode) {
      throw new Error("historical operations are not available in mock mode");
    }
    if (!this.edgar && mode !== "analysis") {
      throw new Error("EDGAR client is not configured: set SEC_USER_AGENT");
    }
    if (this.running) {
      throw new Error("agent loop is already running, retry when the current cycle ends");
    }
    const days = enumerateCaptureDays(options.from, options.to);
    if (days.length === 0) {
      throw new Error("invalid date range");
    }

    this.running = true;
    const rulesetId = this.config.rules.rulesetId;
    const startedAt = new Date().toISOString();
    const totals = emptySummary();
    const results: BackfillDay[] = [];
    let cancelled = false;

    try {
      if (options.mode === "download" && options.download && this.edgar) {
        const { id, retryDays } = options.download;
        const selectedDays = retryDays ?? days;
        try {
          await downloadDateRange(this.db, this.edgar, {
            jobId: id,
            days: selectedDays,
            maxDocumentsPerDay: options.maxDocumentsPerDay,
            concurrency: this.config.edgarDownloadConcurrency,
            retryFailedOnly: retryDays !== undefined,
            signal: hooks.signal,
            onDocuments: hooks.onDocuments,
            onDay: async (result) => {
              results.push(result);
              totals.purchases += result.purchases;
              if (result.error) totals.errors.push(`${result.day}: ${result.error}`);
              await hooks.onProgress?.({
                totalDays: selectedDays.length,
                completedDays: results.length,
                currentDay: result.day,
                result,
              });
            },
          });
        } catch (error) {
          if (!hooks.signal?.aborted) throw error;
          cancelled = true;
        }
        return {
          from: options.from, to: options.to, days: results, totals, cancelled,
          started_at: startedAt, finished_at: new Date().toISOString(),
        };
      }

      for (const day of days) {
        if (hooks.isCancelled?.()) {
          cancelled = true;
          break;
        }
        await hooks.onProgress?.({
          totalDays: days.length,
          completedDays: results.length,
          currentDay: day,
          result: null,
        });

        const dayStartedAt = Date.now();
        let dayResult: BackfillDay;
        try {
          const batch = mode === "analysis" ? null : await this.edgar?.captureDay(
            new Date(`${day}T00:00:00.000Z`),
            options.maxDocumentsPerDay,
          );
          const fetchedAt = Date.now();
          const summary = emptySummary();
          if (mode === "download" && batch) {
            const purchases = batch.purchases.filter((purchase) => isPurchaseRecord(purchase) && purchase.issuerCik);
            summary.purchases = await this.db.insertPurchases(purchases);
          } else if (mode === "analysis") {
            const purchases = await this.db.purchasesFiledOn(day);
            mergeSummary(summary, await this.processBatch(purchases, {
              synthetic: false,
              deliver: options.deliver === true,
              storedFilingDay: day,
            }, rulesetId));
          } else if (batch) {
            if (options.force) {
              await this.db.forgetSeenFilings(batch.filings.map((filing) => filing.accession));
            }
            mergeSummary(summary, await this.processBatch(batch.purchases, {
              synthetic: false,
              deliver: options.deliver === true,
            }, rulesetId));
          }
          const pipelineMs = Date.now() - fetchedAt;
          mergeSummary(totals, summary);
          const fetchErrors =
            batch && batch.documentErrors > 0
              ? `${batch.documentErrors} documents not downloaded`
              : null;
          if (fetchErrors) totals.errors.push(`${day}: ${fetchErrors}`);
          dayResult = {
            day,
            index_rows: batch?.indexRows ?? 0,
            form4_filings: batch?.form4Filings ?? 0,
            documents: batch?.documents ?? 0,
            document_errors: batch?.documentErrors ?? 0,
            purchases: mode === "replay" ? batch?.purchases.length ?? 0 : summary.purchases,
            new_candidates: summary.newCandidates,
            new_signals: summary.newSignals,
            duplicates: summary.duplicates,
            delivered: summary.delivered,
            skipped: options.deliver !== true && summary.newSignals > 0,
            error: [...summary.errors, ...(fetchErrors ? [fetchErrors] : [])].join("; ") || null,
            index_ms: batch?.indexMs ?? 0,
            documents_ms: batch?.documentsMs ?? 0,
            pipeline_ms: pipelineMs,
            total_ms: Date.now() - dayStartedAt,
          };
        } catch (error) {
          const message = messageOf(error);
          totals.errors.push(`${day}: ${message}`);
          dayResult = {
            day,
            index_rows: 0,
            form4_filings: 0,
            documents: 0,
            document_errors: 0,
            purchases: 0,
            new_candidates: 0,
            new_signals: 0,
            duplicates: 0,
            delivered: 0,
            skipped: false,
            error: message,
            index_ms: 0,
            documents_ms: 0,
            pipeline_ms: 0,
            total_ms: Date.now() - dayStartedAt,
          };
          this.logger.warn("backfill day failed", { day, error: message });
        }
        results.push(dayResult);
        await hooks.onProgress?.({
          totalDays: days.length,
          completedDays: results.length,
          currentDay: day,
          result: dayResult,
        });
      }
    } finally {
      this.running = false;
      this.lastRunAt = new Date().toISOString();
    }

    const finishedAt = new Date().toISOString();
    const measured = results.filter((day) => day.total_ms > 0);
    const averageMs =
      measured.length > 0
        ? Math.round(measured.reduce((sum, day) => sum + day.total_ms, 0) / measured.length)
        : 0;
    const maxMs = measured.reduce((max, day) => Math.max(max, day.total_ms), 0);
    this.logger.info("backfill finished", {
      from: options.from,
      to: options.to,
      days: results.length,
      purchases: totals.purchases,
      candidates: totals.newCandidates,
      signals: totals.newSignals,
      cancelled,
      average_day_ms: averageMs,
      max_day_ms: maxMs,
    });
    return {
      from: options.from,
      to: options.to,
      days: results,
      totals,
      cancelled,
      started_at: startedAt,
      finished_at: finishedAt,
    };
  }

  private async processBatch(
    purchases: readonly Purchase[],
    options: ProcessOptions,
    rulesetId: RulesetId,
  ): Promise<RunSummary> {
    const summary = emptySummary();
    const storedDay = options.storedFilingDay;
    // Existing pending work on the filing date is considered with the new candidates.
    if (this.config.agent.enabled && !storedDay) await this.drainTriageInto(summary, options);

    const relevant = purchases.filter(
      (purchase) => isPurchaseRecord(purchase) && purchase.issuerCik,
    );
    summary.purchases = relevant.length;
    const batchOwnershipReports = relevant.filter((purchase) => purchase.ownership);
    const groups = new Map<string, Purchase[]>();
    for (const purchase of relevant) {
      const key = purchase.accession || `accessionless:${purchase.ownerCik}:${purchase.tradeDate}`;
      const group = groups.get(key);
      if (group) group.push(purchase);
      else groups.set(key, [purchase]);
    }

    for (const [groupKey, group] of groups) {
      const first = group[0];
      if (!first) continue;
      const accession = first.accession;
      if (!storedDay && await this.db.hasSeenFiling(accession || groupKey)) {
        summary.duplicates += group.length;
        continue;
      }
      if (!storedDay) await this.db.insertPurchases(group);
      const ordered = [...group].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
      for (const purchase of ordered) {
        try {
          await this.processPurchase(purchase, summary, options, batchOwnershipReports, rulesetId);
        } catch (error) {
          const message = messageOf(error);
          summary.errors.push(message);
          this.logger.error("purchase processing failed", {
            accession: purchase.accession,
            error: message,
          });
        }
      }
      if (!storedDay) {
        await this.db.markSeenFilings([{ accession: accession || groupKey, formType: "4", filed: first.filed }]);
      }
    }

    if (!storedDay && !options.synthetic && this.config.jobs.evalOnPoll) {
      summary.evaluated += await this.evaluatePending(10);
    }
    if (this.config.agent.enabled) await this.drainTriageInto(summary, options);
    await this.applyFeedbackInto(summary);
    return summary;
  }

  private async decide(
    purchase: Purchase,
    history: readonly Purchase[],
    batchOwnershipReports: readonly Purchase[],
    rulesetId: RulesetId,
  ): Promise<RuleDecision | null> {
    const issuerKey = issuerKeyOf(purchase);
    const clusterState = await this.db.getState(`cluster:${issuerKey}`);

    const evaluate = async (enrichment: Enrichment | null): Promise<RuleDecision | null> => {
      let decision = evaluatePurchase(purchase, history, rulesetId, {
        state: clusterState,
        batchOwnershipReports,
        enrichment,
      });
      if (decision?.event.kind === "single_usa") {
        const singleState = await this.db.getState(decision.stateKey);
        if (singleState) {
          decision = evaluatePurchase(purchase, history, rulesetId, {
            state: singleState,
            batchOwnershipReports,
            enrichment,
          });
        }
      }
      return decision;
    };

    // Enrichment only moves the score and the reason codes, never whether a
    // signal exists, so the price call is skipped for non-qualifying purchases.
    const base = await evaluate(null);
    if (!base) return null;
    const enrichment = await this.priceEnrichment(purchase);
    if (!enrichment) return base;
    return (await evaluate(enrichment)) ?? base;
  }

  /** One-month price change for the ticker, or null when unavailable in time. */
  private async priceEnrichment(purchase: Purchase): Promise<Enrichment | null> {
    if (!this.prices.enabled) return null;
    if ((purchase.market || "US").toUpperCase() !== "US") return null;
    if (!purchase.ticker) return null;
    return this.prices.forTicker(purchase.ticker);
  }

  private async processPurchase(
    purchase: Purchase,
    summary: RunSummary,
    options: ProcessOptions,
    batchOwnershipReports: readonly Purchase[],
    rulesetId: RulesetId,
  ): Promise<void> {
    const purchases = await this.db.allPurchasesForIssuer(purchase.issuerCik);
    const history = options.storedFilingDay
      ? purchases.filter((row) => row.filed && row.filed <= purchase.filed)
      : purchases;
    const decision = await this.decide(purchase, history, batchOwnershipReports, rulesetId);
    if (!decision) return;

    const event = decision.event;
    if ((await this.db.getSignal(event.event_id)) || (await this.db.getCandidate(event.event_id))) {
      summary.duplicates += 1;
      return;
    }

    // The indirect form can arrive in an earlier poll and qualify on its own.
    // Once the direct form arrives, don't send a second alert for that trade.
    if (event.kind === "single_usa" && purchase.ownership?.type === "D") {
      for (const report of history.filter((row) => isIndirectReportOf(row, purchase))) {
        const id = singleEventId(event.ticker, ownerKeyOf(report), report.tradeDate);
        const prior = await this.db.getSignal(id) ?? (await this.db.getCandidate(id))?.event;
        if (prior?.sec_url === secUrlOf(report) && prior.trigger_value === report.value) {
          summary.duplicates += 1;
          return;
        }
      }
    }

    if (!this.config.agent.enabled) {
      await this.processLegacySignal(event, decision, purchase, summary, options);
      return;
    }

    const codes = event.reason_codes ?? [];
    const factor = weightFactor(codes, await this.db.weightMap(), this.config.agent);
    const weighted = weightedScore(event.score, factor);
    const inserted = await this.db.insertCandidate({
      event,
      baseScore: event.score,
      weightedScore: weighted,
      reasonCodes: codes,
      accession: event.accession,
      tradeDate: purchase.tradeDate,
      filed: purchase.filed,
      status: "pending",
    });
    if (!inserted) {
      summary.duplicates += 1;
      return;
    }
    summary.newCandidates += 1;
    this.logger.info("candidate queued", {
      event_id: event.event_id,
      ticker: event.ticker,
      kind: event.kind,
      base_score: event.score,
      weighted_score: weighted,
      reason_codes: codes,
    });
  }

  /**
   * AGENT_ENABLED=false keeps the pre-agent behaviour: enrich, persist and
   * deliver every rule hit as an alert. The candidate row is still written, so
   * the audit trail is identical in shape.
   */
  private async processLegacySignal(
    event: SignalEvent,
    decision: RuleDecision,
    purchase: Purchase,
    summary: RunSummary,
    options: ProcessOptions,
  ): Promise<void> {
    const codes = event.reason_codes ?? [];
    await this.db.insertCandidate({
      event,
      baseScore: event.score,
      weightedScore: event.score,
      reasonCodes: codes,
      accession: event.accession,
      tradeDate: purchase.tradeDate,
      filed: purchase.filed,
      status: "alert",
    });

    const [similar, news] = await Promise.all([
      this.connectors.pinecone.findSimilar(event),
      this.connectors.exa.search(event),
    ]);
    if (similar.length > 0) event.similar = similar;
    if (news.length > 0) event.news = news;
    event.explanation =
      (this.llm.enabled
        ? await this.llm.explain({
            system: buildSystemPrompt(),
            user: buildUserPrompt({ event, news, similar }),
          })
        : null) ?? templateExplanation(event);
    event.synthetic = options.synthetic === true;
    event.status = "alert";

    if (!(await this.db.insertSignal(event, options.synthetic === true, "alert"))) {
      summary.duplicates += 1;
      return;
    }

    await this.db.upsertState({
      key: decision.stateKey,
      issuerKey: decision.issuerKey,
      lastCount: decision.count,
      lastTotal: decision.total,
      lastEventId: event.event_id,
      expiresAt: decision.expiresAt,
    });
    summary.newSignals += 1;
    this.bus.publish(event);
    this.logger.info("signal published", {
      event_id: event.event_id,
      ticker: event.ticker,
      kind: event.kind,
      priority: event.priority,
      insiders: event.insider_count,
    });

    await this.connectors.pinecone.remember(event);

    const delivery =
      options.deliver === false ? await this.skipDelivery(event) : await this.deliverWithRetry(event);
    if (delivery.ok) {
      summary.delivered += 1;
    } else if (delivery.status === "failed") {
      summary.deliveryFailures += 1;
      if (delivery.error) summary.errors.push(`telegram: ${delivery.error}`);
    }

    if (this.config.jobs.evalOnPoll) {
      summary.evaluated += await this.evaluateSignalRows(event);
    }
  }

  private mergeTriage(summary: RunSummary, triage: TriageSummary): void {
    summary.triaged += triage.selected;
    summary.newSignals += triage.alerts + triage.watchlists;
    summary.delivered += triage.delivered;
    summary.deliveryFailures += triage.deliveryFailures;
    summary.duplicates += triage.duplicates;
    summary.evaluated += triage.evaluated;
    summary.feedbackApplied += triage.feedbackApplied;
  }

  private async drainTriage(options: ProcessOptions = {}): Promise<TriageSummary> {
    return triagePending({
      config: this.config,
      db: this.db,
      connectors: this.connectors,
      llm: this.llm,
      bus: this.bus,
      logger: this.logger,
      fetchImpl: this.fetchImpl,
      deliver: (event) =>
        options.deliver === false ? this.skipDelivery(event) : this.deliverWithRetry(event),
    }, options.storedFilingDay);
  }

  private async drainTriageInto(
    summary: RunSummary,
    options: ProcessOptions = {},
  ): Promise<void> {
    try {
      this.mergeTriage(summary, await this.drainTriage(options));
    } catch (error) {
      const message = messageOf(error);
      summary.errors.push(`triage: ${message}`);
      this.logger.error("triage drain failed", { error: message });
    }
  }

  private async applyFeedbackInto(summary: RunSummary): Promise<void> {
    try {
      const feedback = await applyFeedback(this.config.agent.feedbackHorizon, {
        config: this.config,
        db: this.db,
        logger: this.logger,
      });
      summary.feedbackApplied += feedback.applied;
    } catch (error) {
      const message = messageOf(error);
      summary.errors.push(`feedback: ${message}`);
      this.logger.warn("weight feedback failed", { error: message });
    }
  }

  /**
   * Public entrypoint used by the demo and the manual endpoint. Serialized with
   * the same `running` flag as a poll, so triage never overlaps ingestion.
   */
  async triagePending(): Promise<TriageSummary> {
    if (!this.config.agent.enabled) return emptyTriageSummary();
    if (this.running) {
      this.logger.warn("triage skipped, agent loop is already running");
      return emptyTriageSummary();
    }
    this.running = true;
    try {
      return await this.drainTriage();
    } finally {
      this.running = false;
      this.lastRunAt = new Date().toISOString();
    }
  }

  /**
   * Backfill replays historical filings without pretending they are new. The
   * message is still recorded so the admin console shows why nothing was sent.
   */
  private async skipDelivery(event: SignalEvent): Promise<DeliveryResult> {
    const detail = "backfill: invio Telegram disattivato";
    await this.db.recordDelivery({
      eventId: event.event_id,
      channel: "telegram",
      chunkIndex: 0,
      status: "skipped",
      error: detail,
    });
    return {
      ok: false,
      status: "skipped",
      chunks: 1,
      sent: 0,
      messageIds: [],
      error: detail,
    };
  }

  private async deliverWithRetry(event: SignalEvent): Promise<DeliveryResult> {
    let last: DeliveryResult = {
      ok: false,
      status: "failed",
      chunks: 0,
      sent: 0,
      messageIds: [],
      error: "delivery was not attempted",
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      last = await this.connectors.telegram.deliver(event);
      if (last.ok || last.status !== "failed") return last;
      if (attempt < 2) {
        const backoff = 1000 * 2 ** attempt;
        this.logger.warn("telegram retry scheduled", {
          event_id: event.event_id,
          backoff_ms: backoff,
        });
        await sleep(backoff);
      }
    }
    return last;
  }

  private async evaluateSignalRows(event: SignalEvent, now = new Date(), benchmark?: readonly PriceBar[]): Promise<number> {
    try {
      const source = this.config.mockMode ? "synthetic" : "yahoo";
      const filingDate = event.filing_date?.slice(0, 10);
      const existing = await this.db.evalsForEvent(event.event_id);
      const missingHorizons = HORIZONS.filter((horizon) => !existing.some((saved) =>
        saved.horizon === horizon && saved.source === source && saved.filingDate === filingDate,
      ));
      const rows = await evaluateSignal(event, {
        mockMode: this.config.mockMode,
        priceApiUrl: this.config.priceApiUrl,
        logger: this.logger,
        fetchImpl: this.fetchImpl,
        now,
        benchmark,
        missingHorizons,
      });
      return this.db.upsertEvals(rows);
    } catch (error) {
      this.logger.warn("return evaluation failed", {
        event_id: event.event_id,
        error: messageOf(error),
      });
      return 0;
    }
  }

  async evaluateRecent(limit = 10): Promise<number> {
    if (this.running) throw new Error("agent loop is already running");
    this.running = true;
    try {
      return await this.evaluatePending(limit);
    } finally {
      this.running = false;
    }
  }

  private async evaluatePending(limit: number): Promise<number> {
    const now = new Date();
    const filedBefore = this.config.mockMode ? undefined : lastCompletedMarketDay(now);
    const events = await this.db.signalsNeedingEval(limit, filedBefore);
    const oldestFiling = filedBefore
      ? events.map((event) => event.filing_date?.slice(0, 10) ?? "").filter(Boolean).sort()[0]
      : undefined;
    const benchmark = oldestFiling
      ? await loadEvaluationBenchmark(oldestFiling, now, {
          priceApiUrl: this.config.priceApiUrl,
          fetchImpl: this.fetchImpl,
        })
      : undefined;
    let written = 0;
    for (const event of events) {
      written += await this.evaluateSignalRows(event, now, benchmark);
      if (filedBefore) await this.db.markSignalEvalChecked(event.event_id, now.toISOString());
    }
    return written;
  }
}
