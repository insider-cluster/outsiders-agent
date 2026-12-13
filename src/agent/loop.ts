/**
 * The agent loop.
 *
 * Pipeline for every new purchase:
 *   rules -> correlation state -> enrichment -> explanation -> persistence ->
 *   Telegram delivery -> return evaluation.
 *
 * Every optional stage degrades to a no-op. Telegram is retried with backoff,
 * but a delivery failure never removes the signal from storage or the status
 * page. The loop also owns the real-mode scheduler and skips overlapping runs.
 */

import type { AppConfig } from "../config.ts";
import { getRuleset } from "../rules/registry.ts";
import type { RulesetId } from "../rules/registry.ts";
import type { ActiveRuleset } from "../rules/selection.ts";
import type { AgentDb } from "../db-interface.ts";
import type { ConnectorSet } from "../connectors/base.ts";
import type { LlmClient } from "./llm.ts";
import type { SecClient } from "../edgar/client.ts";
import { downloadDateRange, type DownloadProgress } from "../edgar/download.ts";
import { discoverFilings, downloadQueuedFilings, type LiveFilingSource } from "../edgar/live-ingestion.ts";
import type { FetchLike } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { SignalBus } from "../bus.ts";
import { buildSystemPrompt, buildUserPrompt, templateExplanation } from "./prompt.ts";
import { deliverQueuedAlert, deliveryIntent, type DeliveryDeps } from "./delivery.ts";
import { evaluateSignalOutcome, HORIZONS, lastCompletedMarketDay, loadEvaluationBenchmark, type PriceBar } from "../eval/returns.ts";
import { emptyTriageSummary, triagePending } from "./triage.ts";
import type { TriageSummary } from "./triage.ts";
import { applyFeedback, weightFactor, weightedScore } from "./weights.ts";
import {
  addDays,
  evaluatePurchase,
  isIndirectReportOf,
  issuerKeyOf,
  ownerKeyOf,
  secUrlOf,
  singleEventId,
} from "../rules/cluster.ts";
import { isPurchaseRecord } from "../edgar/form4.ts";
import type { CorrelationUpdate, Enrichment, Purchase, RuleDecision, SignalEvent } from "../rules/types.ts";
import { PriceEnricher } from "../market/prices.ts";
import type { PriceSnapshot } from "../market/prices.ts";
import { YahooMarketData, type MarketData } from "../market/yahoo.ts";

// Detection only inspects the cluster window plus the same owner's previous
// purchases (first-buy is decided by a >365d gap), and mirror detection needs
// an equal tradeDate. Fetch exactly that union instead of downloading the
// issuer's whole history for every purchase.
const HISTORY_LOOKBACK_DAYS = 366;

function isIsoTradeDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));
}

interface IssuerHistoryCache {
  lookbackDays: number;
  clusterDays: number;
  rowsByIssuer: Map<string, Purchase[]>;
}

export interface AgentDeps {
  config: AppConfig;
  db: AgentDb;
  connectors: ConnectorSet;
  llm: LlmClient;
  bus: SignalBus;
  logger: Logger;
  edgar?: (LiveFilingSource & Pick<SecClient, "captureDay">) | null;
  fetchImpl?: FetchLike;
  rulesets?: Pick<ActiveRuleset, "current">;
  marketData?: MarketData;
  prices?: Pick<PriceEnricher, "enabled" | "forTicker" | "snapshot">;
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

export interface EvaluationBatch {
  written: number;
  failed: number;
  missing: number;
  notDue: number;
  notEligible: number;
}

export interface ProcessOptions {
  synthetic?: boolean;
  signal?: AbortSignal;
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
  rulesetId?: RulesetId;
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

function correlationUpdate(decision: RuleDecision): CorrelationUpdate {
  return {
    key: decision.stateKey,
    issuerKey: decision.issuerKey,
    lastCount: decision.count,
    lastTotal: decision.total,
    lastEventId: decision.event.event_id,
    expiresAt: decision.expiresAt,
  };
}

export class AgentLoop {
  private readonly config: AppConfig;
  private readonly db: AgentDb;
  private readonly connectors: ConnectorSet;
  private readonly llm: LlmClient;
  private readonly bus: SignalBus;
  private readonly logger: Logger;
  private readonly edgar: NonNullable<AgentDeps["edgar"]> | null;
  private readonly fetchImpl: FetchLike;
  private readonly prices: NonNullable<AgentDeps["prices"]>;
  private readonly marketData: MarketData;
  private readonly rulesets?: Pick<ActiveRuleset, "current">;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private lastRunAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastSummary: RunSummary | null = null;
  private lastError: string | null = null;
  private polls = 0;

  constructor(deps: AgentDeps) {
    this.config = deps.config;
    this.rulesets = deps.rulesets;
    this.db = deps.db;
    this.connectors = deps.connectors;
    this.llm = deps.llm;
    this.bus = deps.bus;
    this.logger = deps.logger.child("agent");
    this.edgar = deps.edgar ?? null;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.marketData = deps.marketData ?? new YahooMarketData(this.config.priceApiUrl, this.fetchImpl);
    this.prices = deps.prices ?? new PriceEnricher({
      priceApiUrl: this.config.mockMode || !this.config.prices.enabled ? "" : this.config.priceApiUrl,
      logger: this.logger,
      marketData: this.marketData,
      timeoutMs: this.config.prices.timeoutMs,
      cacheTtlMs: this.config.prices.cacheTtlSeconds * 1000,
      lookbackDays: this.config.prices.lookbackDays,
    });
  }

  priceStatus(): PriceSnapshot {
    return this.prices.snapshot();
  }

  private currentRules() {
    return this.rulesets?.current() ?? this.config.rules;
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

  start(trigger: () => Promise<unknown>, intervalMs = this.config.pollIntervalSeconds * 1000): void {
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
    const tick = () => void trigger().catch((error: unknown) => {
      this.logger.error("scheduled poll admission failed", { error: messageOf(error) });
    });
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runPoll(signal?: AbortSignal): Promise<RunSummary> {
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
    this.running = true;
    this.polls += 1;
    const summary = emptySummary();
    const rulesetId = this.currentRules().rulesetId;
    try {
      signal?.throwIfAborted();
      // Drain candidates left pending by a previous cycle before fetching new
      // filings, so old work never starves behind a busy EDGAR batch.
      if (this.config.agent.enabled) await this.drainTriageInto(summary, { signal });
      await this.recoverDeliveries(summary, signal);
      summary.errors.push(...await discoverFilings(this.db, this.edgar, this.config.jobs.edgarMaxPages, new Date(), signal));
      const batch = await downloadQueuedFilings(
        this.db,
        this.edgar,
        this.config.jobs.edgarMaxDocumentsPerPoll,
        this.config.edgarConcurrency,
        signal,
      );
      summary.errors.push(...batch.errors);
      mergeSummary(summary, await this.processBatch(batch.purchases, { signal }, rulesetId, false, batch.filings));
      for (const filing of batch.filings) {
        if (!await this.db.hasSeenFiling(filing.accession)) {
          await this.db.deferLiveFiling(filing.accession, "filing_analysis_incomplete");
        }
      }
      this.lastError = null;
    } catch (error) {
      const message = signal?.aborted ? "poll_interrupted" : messageOf(error);
      this.lastError = message;
      this.logger.error("EDGAR poll failed", { error: message });
      summary.errors.push(message);
    } finally {
      this.running = false;
      this.lastRunAt = new Date().toISOString();
      this.lastPollAt = this.lastRunAt;
      this.lastSummary = summary;
    }
    return summary;
  }

  /**
   * Process a batch of normalized transactions. The method is serialized: a
   * concurrent call returns a skipped summary instead of racing correlation state.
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
      return await this.processBatch(purchases, options, this.currentRules().rulesetId);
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
    const rulesetId = options.rulesetId ?? this.currentRules().rulesetId;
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
            { signal: hooks.signal },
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
              signal: hooks.signal,
            }, rulesetId));
          } else if (batch) {
            if (options.force) {
              await this.db.forgetSeenFilings(batch.filings.map((filing) => filing.accession));
            }
            mergeSummary(summary, await this.processBatch(batch.purchases, {
              synthetic: false,
              deliver: options.deliver === true,
              signal: hooks.signal,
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
          if (hooks.signal?.aborted) {
            cancelled = true;
            break;
          }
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
    drainFirst = true,
    filings?: readonly { accession: string; form: string }[],
  ): Promise<RunSummary> {
    const summary = emptySummary();
    const storedDay = options.storedFilingDay;
    const formByAccession = new Map(filings?.map((filing) => [filing.accession, filing.form]));
    // Existing pending work on the filing date is considered with the new candidates.
    if (drainFirst && this.config.agent.enabled && !storedDay) await this.drainTriageInto(summary, options);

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

    // Bounded detection-history reads, cached per batch on their exact query
    // key (identical for multi-line filings by the same owner).
    const clusterDays = getRuleset(rulesetId).metadata.thresholds.clusterDays;
    const historyCache: IssuerHistoryCache = {
      lookbackDays: Math.max(HISTORY_LOOKBACK_DAYS, clusterDays),
      clusterDays,
      rowsByIssuer: new Map(),
    };

    for (const [groupKey, group] of groups) {
      options.signal?.throwIfAborted();
      const first = group[0];
      if (!first) continue;
      const accession = first.accession;
      if (!storedDay && await this.db.hasSeenFiling(accession || groupKey)) {
        summary.duplicates += group.length;
        continue;
      }
      if (!storedDay) await this.db.insertPurchases(group);
      const ordered = [...group].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
      let groupFailed = false;
      for (const purchase of ordered) {
        options.signal?.throwIfAborted();
        try {
          await this.processPurchase(purchase, summary, options, batchOwnershipReports, rulesetId, historyCache);
        } catch (error) {
          options.signal?.throwIfAborted();
          groupFailed = true;
          const message = messageOf(error);
          summary.errors.push(message);
          this.logger.error("purchase processing failed", {
            accession: purchase.accession,
            error: message,
          });
        }
      }
      if (!storedDay && !groupFailed) {
        await this.db.markSeenFilings([{
          accession: accession || groupKey, formType: formByAccession.get(accession) ?? "4", filed: first.filed,
        }]);
      }
    }

    options.signal?.throwIfAborted();
    if (!storedDay && !options.synthetic && this.config.jobs.evalOnPoll) {
      summary.evaluated += (await this.evaluatePending(10, options.signal)).written;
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

  private async issuerHistory(
    purchase: Purchase,
    storedFilingDay: string | undefined,
    cache?: IssuerHistoryCache,
  ): Promise<Purchase[]> {
    if (cache && isIsoTradeDate(purchase.tradeDate)) {
      const end = purchase.tradeDate;
      const windowFrom = addDays(end, -cache.clusterDays);
      const lookbackFrom = addDays(end, -cache.lookbackDays);
      const filedOnOrBefore = storedFilingDay ? purchase.filed : undefined;
      const key = [
        purchase.issuerCik, purchase.ownerCik, purchase.ownerName,
        windowFrom, lookbackFrom, end, filedOnOrBefore ?? "",
      ].join("|");
      let rows = cache.rowsByIssuer.get(key);
      if (!rows) {
        rows = await this.db.allPurchasesForIssuer(purchase.issuerCik, {
          tradeDateFrom: lookbackFrom,
          tradeDateTo: end,
          filedOnOrBefore,
          clusterWindowFrom: windowFrom,
          ownerCik: purchase.ownerCik,
          ownerName: purchase.ownerName,
        });
        cache.rowsByIssuer.set(key, rows);
      }
      const ownerKey = ownerKeyOf(purchase);
      return rows.filter((row) =>
        ((row.tradeDate >= windowFrom && row.tradeDate <= end) ||
          (ownerKeyOf(row) === ownerKey && row.tradeDate >= lookbackFrom && row.tradeDate <= end)) &&
        (!storedFilingDay || (row.filed && row.filed <= purchase.filed))
      );
    }
    const purchases = await this.db.allPurchasesForIssuer(purchase.issuerCik);
    return storedFilingDay
      ? purchases.filter((row) => row.filed && row.filed <= purchase.filed)
      : purchases;
  }

  private async processPurchase(
    purchase: Purchase,
    summary: RunSummary,
    options: ProcessOptions,
    batchOwnershipReports: readonly Purchase[],
    rulesetId: RulesetId,
    historyCache?: IssuerHistoryCache,
  ): Promise<void> {
    const history = await this.issuerHistory(purchase, options.storedFilingDay, historyCache);
    const decision = await this.decide(purchase, history, batchOwnershipReports, rulesetId);
    if (!decision) return;

    const event = decision.event;
    event.synthetic = options.synthetic === true;
    if ((await this.db.hasSignal(event.event_id)) || (await this.db.hasCandidate(event.event_id))) {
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
      correlation: correlationUpdate(decision),
      deliveryPolicy: options.deliver === false ? "skip" : "send",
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

    const correlation = correlationUpdate(decision);
    const result = await this.db.finalizeCandidate({
      eventId: event.event_id,
      event,
      status: "alert",
      correlation,
      delivery: deliveryIntent(event, options.deliver !== false),
      candidate: {
        event,
        baseScore: event.score,
        weightedScore: event.score,
        reasonCodes: event.reason_codes ?? [],
        accession: event.accession,
        tradeDate: purchase.tradeDate,
        filed: purchase.filed,
        correlation,
        deliveryPolicy: options.deliver === false ? "skip" : "send",
      },
    });
    if (!result.signalInserted) {
      summary.duplicates += 1;
      return;
    }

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

    const delivery = await deliverQueuedAlert(this.deliveryDeps(), event.event_id);
    if (delivery?.ok) {
      summary.delivered += 1;
    } else if (delivery?.status === "failed") {
      summary.deliveryFailures += 1;
      if (delivery.error) summary.errors.push(`telegram: ${delivery.error}`);
    }

    if (this.config.jobs.evalOnPoll) {
      summary.evaluated += (await this.evaluateSignalRows(event, undefined, undefined, options.signal)).written;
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
    summary.errors.push(...triage.errors);
  }

  private async drainTriage(options: ProcessOptions = {}): Promise<TriageSummary> {
    return triagePending({
      config: { ...this.config, rules: this.currentRules() },
      db: this.db,
      connectors: this.connectors,
      llm: this.llm,
      bus: this.bus,
      logger: this.logger,
      fetchImpl: this.fetchImpl,
      marketData: this.marketData,
      sendAlerts: options.deliver,
      signal: options.signal,
    }, options.storedFilingDay);
  }

  private async drainTriageInto(
    summary: RunSummary,
    options: ProcessOptions = {},
  ): Promise<void> {
    try {
      this.mergeTriage(summary, await this.drainTriage(options));
    } catch (error) {
      options.signal?.throwIfAborted();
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

  private deliveryDeps(): DeliveryDeps {
    return {
      db: this.db,
      logger: this.logger,
      send: (event, chunks) => this.connectors.telegram.deliver(event, chunks),
    };
  }

  private async recoverDeliveries(summary: RunSummary, signal?: AbortSignal): Promise<void> {
    const deps = this.deliveryDeps();
    for (let i = 0; i < 10; i += 1) {
      signal?.throwIfAborted();
      const delivery = await deliverQueuedAlert(deps);
      if (!delivery) break;
      if (delivery.ok) summary.delivered += 1;
      else if (delivery.status === "failed") summary.deliveryFailures += 1;
    }
  }

  private async evaluateSignalRows(
    event: SignalEvent,
    now = new Date(),
    benchmark?: readonly PriceBar[],
    signal?: AbortSignal,
  ): Promise<EvaluationBatch> {
    const result: EvaluationBatch = { written: 0, failed: 0, missing: 0, notDue: 0, notEligible: 0 };
    try {
      const source = this.config.mockMode ? "synthetic" : "yahoo";
      const filingDate = event.filing_date?.slice(0, 10);
      const existing = await this.db.evalsForEvent(event.event_id);
      const missingHorizons = HORIZONS.filter((horizon) => !existing.some((saved) =>
        saved.horizon === horizon && saved.source === source && saved.filingDate === filingDate,
      ));
      const outcome = await evaluateSignalOutcome(event, {
        mockMode: this.config.mockMode,
        priceApiUrl: this.config.priceApiUrl,
        logger: this.logger,
        marketData: this.marketData,
        signal,
        now,
        benchmark,
        missingHorizons,
      });
      if (outcome.status === "evaluated") {
        result.written = await this.db.upsertEvals(outcome.rows);
        if (outcome.missingHorizons > 0) result.missing += 1;
      } else if (outcome.status === "provider_error") result.failed += 1;
      else if (outcome.status === "missing_data") result.missing += 1;
      else if (outcome.status === "not_eligible") result.notEligible += 1;
      else result.notDue += 1;
    } catch (error) {
      signal?.throwIfAborted();
      this.logger.warn("return evaluation failed", {
        event_id: event.event_id,
        error: messageOf(error),
      });
      result.failed += 1;
    }
    return result;
  }

  async evaluateRecent(limit = 10): Promise<number> {
    return (await this.evaluateBatchRecent(limit)).written;
  }

  async evaluateBatchRecent(limit = 10, signal?: AbortSignal): Promise<EvaluationBatch> {
    if (this.running) throw new Error("agent loop is already running");
    this.running = true;
    try {
      return await this.evaluatePending(limit, signal);
    } finally {
      this.running = false;
    }
  }

  private async evaluatePending(limit: number, signal?: AbortSignal): Promise<EvaluationBatch> {
    const now = new Date();
    const filedBefore = this.config.mockMode ? undefined : lastCompletedMarketDay(now);
    const events = await this.db.signalsNeedingEval(limit, filedBefore);
    const oldestFiling = filedBefore
      ? events.map((event) => event.filing_date?.slice(0, 10) ?? "").filter(Boolean).sort()[0]
      : undefined;
    const benchmark = oldestFiling
      ? await loadEvaluationBenchmark(oldestFiling, now, {
          priceApiUrl: this.config.priceApiUrl,
          marketData: this.marketData,
          signal,
        })
      : undefined;
    const batch: EvaluationBatch = { written: 0, failed: 0, missing: 0, notDue: 0, notEligible: 0 };
    for (const event of events) {
      signal?.throwIfAborted();
      const outcome = await this.evaluateSignalRows(event, now, benchmark, signal);
      batch.written += outcome.written;
      batch.failed += outcome.failed;
      batch.missing += outcome.missing;
      batch.notDue += outcome.notDue;
      batch.notEligible += outcome.notEligible;
      if (filedBefore) {
        // This records an attempt and rotates the work. Missing rows stay eligible for retry.
        await this.db.markSignalEvalChecked(event.event_id, now.toISOString());
      }
    }
    return batch;
  }
}
