/**
 * Deterministic explanation of the current pipeline state.
 *
 * The admin page should never make the operator guess why a quiet day stayed
 * quiet. These checks look at configuration, the scheduler, the last poll and
 * the persisted counters, then return ordered, actionable findings. They are
 * plain heuristics: they describe evidence, not hidden model reasoning.
 */

import type { AppConfig } from "../config.ts";
import type { AdminCounts, AgentDecisionRow, DbStats } from "../db-records.ts";
import type { JobSnapshot } from "../agent/jobs.ts";
import type { SchedulerStatus } from "../agent/loop.ts";
import type { ConnectorState } from "../connectors/base.ts";

export type DiagnosticSeverity = "critical" | "warning" | "info" | "ok";

export interface DiagnosticItem {
  severity: DiagnosticSeverity;
  code: string;
  title: string;
  detail: string;
  remedy?: string;
}

export interface DiagnosticsInput {
  config: AppConfig;
  stats: DbStats;
  counts: AdminCounts;
  scheduler: SchedulerStatus;
  jobs?: JobSnapshot | null;
  connectors: Record<string, { status: ConnectorState; detail: string }>;
  llm: { enabled: boolean; provider: string; statusText: string };
  lastRejections: AgentDecisionRow[];
}

export interface DiagnosticsResult {
  ok: boolean;
  headline: string;
  items: DiagnosticItem[];
}

function candidateCount(counts: AdminCounts, status: string): number {
  return counts.candidates[status] ?? 0;
}

function decisionCount(counts: AdminCounts, key: string): number {
  return counts.decisions[key] ?? 0;
}

function deliveryCount(counts: AdminCounts, status: string): number {
  return counts.deliveries[status] ?? 0;
}

function plural(value: number, one: string, many: string): string {
  return `${value} ${value === 1 ? one : many}`;
}

export function buildDiagnostics(input: DiagnosticsInput): DiagnosticsResult {
  const { config, stats, counts, scheduler, jobs, connectors, llm } = input;
  const items: DiagnosticItem[] = [];
  const alerts = counts.signals["alert"] ?? 0;
  const finalAlerts = decisionCount(counts, "final:alert");
  const finalSilences = decisionCount(counts, "final:silence");
  const pending = candidateCount(counts, "pending");
  const rejected = candidateCount(counts, "rejected");
  const last = scheduler.last_summary ?? jobs?.last_summary ?? null;
  const lastError = scheduler.last_error ?? jobs?.last_error ?? null;
  const hasJobPoll =
    jobs !== null &&
    jobs !== undefined &&
    Object.values(jobs.last_poll_at_by_reason).some((value) => Boolean(value));

  if (config.mockMode) {
    items.push({
      severity: "warning",
      code: "mock_mode",
      title: "Mock mode: no real SEC capture",
      detail: "The EDGAR poller and scheduler are disabled. The signals shown are fixtures.",
      remedy: "Set MOCK_MODE=false and SEC_USER_AGENT for real capture.",
    });
  } else if (!scheduler.edgar_configured) {
    items.push({
      severity: "critical",
      code: "edgar_missing",
      title: "EDGAR not configured",
      detail: "The SEC client was not created, so no Form 4 can be read.",
      remedy: "Set SEC_USER_AGENT with a real name and email, then restart the service.",
    });
  }

  if (!config.mockMode && !scheduler.enabled) {
    if (!jobs) {
      items.push({
        severity: "critical",
        code: "scheduler_off",
        title: "Scheduler off",
        detail: "The service is in live mode but no periodic poll or external trigger is active.",
        remedy: "Restart the process or configure the external trigger with POLL_SECRET.",
      });
    } else if (!hasJobPoll) {
      items.push({
        severity: "warning",
        code: "no_external_poll_yet",
        title: "Internal scheduler off, no external poll received yet",
        detail:
          "The deployment uses the external trigger, but no POST /internal/poll has arrived yet, " +
          "nor a /check_now from Telegram.",
        remedy: "Check the scheduled machine that calls /internal/poll with reason=external.",
      });
    }
  }

  if (lastError) {
    items.push({
      severity: "critical",
      code: "last_poll_error",
      title: "The last cycle failed",
      detail: lastError.slice(0, 400),
      remedy: "Check SEC_USER_AGENT, reachability of sec.gov and the EDGAR logs.",
    });
  }

  if (last && !last.skipped) {
    if (last.purchases === 0) {
      items.push({
        severity: "warning",
        code: "no_purchases_last_poll",
        title: "The last poll found no purchases",
        detail:
          "No Form 4 with a normalized P code in the last window. " +
          "This may be a day without purchases, or a feed or parsing problem.",
        remedy: "Run a backfill over a known range to verify the EDGAR path.",
      });
    } else if (last.newCandidates === 0 && last.newSignals === 0) {
      items.push({
        severity: "warning",
        code: "no_rule_hits",
        title: "Purchases read, but no rule fired",
        detail:
          `${plural(last.purchases, "purchase read", "purchases read")} and 0 new candidates. ` +
          `Current thresholds: cluster ${config.rules.clusterMinInsiders} insiders / ` +
          `$${config.rules.minTotal.toLocaleString("en-US")} in ${config.rules.clusterDays} days, ` +
          `single purchase $${config.rules.bigTrade.toLocaleString("en-US")}.`,
        remedy: "Compare recent purchases with the thresholds, or widen the window.",
      });
    }
    if (last.errors.length > 0) {
      items.push({
        severity: "warning",
        code: "last_poll_partial",
        title: "The last poll recorded partial errors",
        detail: last.errors.slice(0, 5).join(" · ").slice(0, 500),
        remedy: "Open the process logs for details on the individual filing or connector.",
      });
    }
  }

  if (stats.purchases === 0) {
    items.push({
      severity: "warning",
      code: "no_purchases_stored",
      title: "No purchases stored",
      detail: "The purchases table is empty: the database has never seen a purchase Form 4.",
      remedy: "Run a backfill from an earlier date in the Capture section.",
    });
  } else if (stats.candidates === 0) {
    items.push({
      severity: "warning",
      code: "no_candidates",
      title: "Purchases present, no candidates",
      detail:
        `${plural(stats.purchases, "purchase stored", "purchases stored")} but no ` +
        "candidate created by the deterministic rules.",
      remedy: "Check the thresholds in Configuration and the distribution of recent purchases.",
    });
  }

  if (pending > 0) {
    items.push({
      severity: "info",
      code: "pending_candidates",
      title: `${plural(pending, "pending candidate", "pending candidates")}`,
      detail:
        `Triage processes at most ${config.agent.triageTopK} candidates per cycle ` +
        `(threshold ${config.agent.minScore}).`,
      remedy: "Wait for the next cycle or lower AGENT_TRIAGE_MAX_CANDIDATES.",
    });
  }

  if (rejected > 0 && alerts === 0) {
    const reasons = input.lastRejections
      .slice(0, 3)
      .map((row) => `${row.ticker || "·"}: ${row.rationale}`)
      .join(" · ");
    items.push({
      severity: "warning",
      code: "all_candidates_rejected",
      title: "All candidates were rejected by triage",
      detail: reasons || `${plural(rejected, "candidate rejected", "candidates rejected")}.`,
      remedy:
        "The model or the fallback excluded the candidates. Check the reasons below " +
        "and evaluate AGENT_MIN_SCORE or the news quality.",
    });
  }

  if (
    !config.mockMode &&
    stats.candidates > 0 &&
    finalAlerts === 0 &&
    finalSilences === 0 &&
    decisionCount(counts, "final:watchlist") === 0
  ) {
    items.push({
      severity: "warning",
      code: "no_final_decisions",
      title: "No final decisions recorded",
      detail: "Candidates have not reached the decision stage yet.",
      remedy: "Verify that triage selects at least one candidate and that connectors are not blocking.",
    });
  }

  const telegram = connectors["telegram"];
  if (telegram && telegram.status !== "ready" && !config.mockMode) {
    items.push({
      severity: "warning",
      code: "telegram_not_ready",
      title: "Telegram is not operational",
      detail: telegram.detail,
      remedy: "Set TELEGRAM_CHAT_ID and TELEGRAM_BOT_TOKEN or TELEGRAM_GATEWAY_URL.",
    });
  }

  const failedDeliveries = deliveryCount(counts, "failed");
  const skippedDeliveries = deliveryCount(counts, "skipped");
  if (failedDeliveries > 0) {
    items.push({
      severity: "warning",
      code: "delivery_failures",
      title: `${plural(failedDeliveries, "failed delivery", "failed deliveries")}`,
      detail: "The signal was saved, but Telegram rejected at least one chunk.",
      remedy: "Check the messages in the Messages section and the connector logs.",
    });
  }
  if (skippedDeliveries > 0 && alerts > 0) {
    items.push({
      severity: "info",
      code: "deliveries_skipped",
      title: `${plural(skippedDeliveries, "skipped delivery", "skipped deliveries")}`,
      detail: "Skipped deliveries include historical replays with Telegram sending disabled.",
    });
  }

  const exa = connectors["exa"];
  if (exa && exa.status === "disabled") {
    items.push({
      severity: "info",
      code: "exa_disabled",
      title: "News enrichment disabled",
      detail: "Exa is not configured: triage uses the deterministic fallback.",
    });
  }
  if (!llm.enabled) {
    items.push({
      severity: "info",
      code: "llm_disabled",
      title: "Model missing: deterministic fallback",
      detail: `LLM: ${llm.statusText}. Triage and decision remain possible with heuristics.`,
    });
  }

  if (items.length === 0) {
    items.push({
      severity: "ok",
      code: "healthy",
      title: "No obvious blockers",
      detail:
        `Scheduler ${scheduler.enabled ? "on" : "off"}, ` +
        `${plural(stats.purchases, "purchase", "purchases")} stored, ` +
        `${plural(alerts, "alert published", "alerts published")}.`,
    });
  }

  const critical = items.filter((item) => item.severity === "critical").length;
  const warnings = items.filter((item) => item.severity === "warning").length;
  const headline =
    critical > 0
      ? `${plural(critical, "critical issue", "critical issues")} to fix`
      : warnings > 0
        ? `${plural(warnings, "warning", "warnings")} on the capture path`
        : "Pipeline with no obvious blockers";

  return { ok: critical === 0 && warnings === 0, headline, items };
}
