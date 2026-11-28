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
import type { AgentDb } from "../db-interface.ts";
import type { ConnectorSet } from "../connectors/base.ts";
import type { DeliveryResult } from "../connectors/telegram.ts";
import type { LlmClient } from "./llm.ts";
import type { SecClient } from "../edgar/client.ts";
import type { FetchLike } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { SignalBus } from "../bus.ts";
import { buildSystemPrompt, buildUserPrompt } from "./prompt.ts";
import { evaluateSignal } from "../eval/returns.ts";
import { emptyTriageSummary, triagePending } from "./triage.ts";
import type { TriageSummary } from "./triage.ts";
import { applyFeedback, weightFactor, weightedScore } from "./weights.ts";
import {
  evaluatePurchase,
  issuerKeyOf,
  ownerKeyOf,
  previousBuyDate,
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
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  interval_seconds: number;
  last_run_at: string | null;
  polls: number;
  last_error: string | null;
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

function templateExplanation(event: SignalEvent): string {
  const roles = [...new Set(event.members.map((member) => member.role).filter(Boolean))]
    .slice(0, 3)
    .join(", ");
  const who = roles ? ` da ${roles}` : "";
  return (
    `Il segnale nasce da ${event.insider_count} acquisti dichiarati alla SEC${who}. ` +
    "Sono dati pubblici e non includono intenti o informazioni non depositate. " +
    "Controlla il documento SEC per il dettaglio delle singole operazioni."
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
      polls: this.polls,
      last_error: this.lastError,
    };
  }

  start(intervalMs = this.config.pollIntervalSeconds * 1000): void {
    if (this.config.mockMode) {
      this.logger.info("scheduler disabled in mock mode");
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
      if (summary.errors.length > 0) {
        this.logger.warn("poll finished with errors", { errors: summary.errors });
      }
    } catch (error) {
      this.lastError = messageOf(error);
      this.logger.error("poll failed", { error: this.lastError });
    }
  }

  async runPoll(): Promise<RunSummary> {
    if (this.config.mockMode) {
      this.logger.debug("poll skipped in mock mode");
      return emptySummary(true);
    }
    if (!this.edgar) {
      const message = "EDGAR client is not configured";
      this.lastError = message;
      this.logger.error(message);
      return { ...emptySummary(), errors: [message] };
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
    const summary = emptySummary();
    try {
      // Drain candidates left pending by a previous cycle before the new batch.
      if (this.config.agent.enabled) await this.drainTriageInto(summary);

      const relevant = purchases.filter(
        (purchase) => isPurchaseRecord(purchase) && purchase.issuerCik,
      );
      summary.purchases = relevant.length;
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
        if (await this.db.hasSeenFiling(accession || groupKey)) {
          summary.duplicates += group.length;
          continue;
        }
        await this.db.insertPurchases(group);
        const ordered = [...group].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
        for (const purchase of ordered) {
          try {
            await this.processPurchase(purchase, summary, options);
          } catch (error) {
            const message = messageOf(error);
            summary.errors.push(message);
            this.logger.error("purchase processing failed", {
              accession: purchase.accession,
              error: message,
            });
          }
        }
        if (accession) {
          await this.db.markSeenFilings([
            { accession, formType: "4", filed: first.filed },
          ]);
        } else {
          await this.db.markSeenFilings([
            { accession: groupKey, formType: "4", filed: first.filed },
          ]);
        }
      }

      if (!options.synthetic) {
        summary.evaluated += await this.evaluateRecent();
      }
      if (this.config.agent.enabled) await this.drainTriageInto(summary);
      await this.applyFeedbackInto(summary);
      return summary;
    } finally {
      this.running = false;
      this.lastRunAt = new Date().toISOString();
    }
  }

  private async decide(
    purchase: Purchase,
    history: readonly Purchase[],
  ): Promise<RuleDecision | null> {
    const issuerKey = issuerKeyOf(purchase);
    const previous = previousBuyDate(
      history,
      ownerKeyOf(purchase),
      purchase.issuerCik,
      purchase.tradeDate,
    );
    const clusterState = await this.db.getState(`cluster:${issuerKey}`);

    const evaluate = async (enrichment: Enrichment | null): Promise<RuleDecision | null> => {
      let decision = evaluatePurchase(purchase, history, this.config.rules, {
        state: clusterState,
        previousBuyDate: previous,
        enrichment,
      });
      if (decision?.event.kind === "single_usa") {
        const singleState = await this.db.getState(decision.stateKey);
        if (singleState) {
          decision = evaluatePurchase(purchase, history, this.config.rules, {
            state: singleState,
            previousBuyDate: previous,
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
  ): Promise<void> {
    const history = await this.db.allPurchasesForIssuer(purchase.issuerCik);
    const decision = await this.decide(purchase, history);
    if (!decision) return;

    const event = decision.event;
    if ((await this.db.getSignal(event.event_id)) || (await this.db.getCandidate(event.event_id))) {
      summary.duplicates += 1;
      return;
    }

    if (!this.config.agent.enabled) {
      await this.processLegacySignal(event, decision, summary, options);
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

    const delivery = await this.deliverWithRetry(event);
    if (delivery.ok) {
      summary.delivered += 1;
    } else {
      summary.deliveryFailures += 1;
      if (delivery.error) summary.errors.push(`telegram: ${delivery.error}`);
    }

    summary.evaluated += await this.evaluateSignalRows(event);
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

  private async drainTriage(): Promise<TriageSummary> {
    return triagePending({
      config: this.config,
      db: this.db,
      connectors: this.connectors,
      llm: this.llm,
      bus: this.bus,
      logger: this.logger,
      fetchImpl: this.fetchImpl,
      deliver: (event) => this.deliverWithRetry(event),
    });
  }

  private async drainTriageInto(summary: RunSummary): Promise<void> {
    try {
      this.mergeTriage(summary, await this.drainTriage());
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

  private async evaluateSignalRows(event: SignalEvent): Promise<number> {
    try {
      const rows = await evaluateSignal(event, {
        mockMode: this.config.mockMode,
        priceApiUrl: this.config.priceApiUrl,
        logger: this.logger,
        fetchImpl: this.fetchImpl,
      });
      if (rows.length === 0) return 0;
      await this.db.upsertEvals(rows);
      return rows.length;
    } catch (error) {
      this.logger.warn("return evaluation failed", {
        event_id: event.event_id,
        error: messageOf(error),
      });
      return 0;
    }
  }

  async evaluateRecent(limit = 10): Promise<number> {
    let written = 0;
    for (const event of await this.db.signalsNeedingEval(limit)) {
      written += await this.evaluateSignalRows(event);
    }
    return written;
  }
}
