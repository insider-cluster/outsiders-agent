/**
 * Deterministic explanation of the current pipeline state.
 *
 * The admin page should never make the operator guess why a quiet day stayed
 * quiet. These checks look at configuration, the scheduler, the last poll and
 * the persisted counters, then return ordered, actionable findings. They are
 * plain heuristics: they describe evidence, not hidden model reasoning.
 */

import type { AppConfig } from "../config.ts";
import type { AdminCounts, AgentDecisionRow, DbStats } from "../db.ts";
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
      title: "Modalità mock: nessuna cattura SEC reale",
      detail: "Il poller EDGAR e lo scheduler sono disattivati. I segnali presenti sono fixture.",
      remedy: "Imposta MOCK_MODE=false e SEC_USER_AGENT per la cattura reale.",
    });
  } else if (!scheduler.edgar_configured) {
    items.push({
      severity: "critical",
      code: "edgar_missing",
      title: "EDGAR non configurato",
      detail: "Il client SEC non è stato creato, quindi nessun Form 4 può essere letto.",
      remedy: "Imposta SEC_USER_AGENT con nome ed email reali, poi riavvia il servizio.",
    });
  }

  if (!config.mockMode && !scheduler.enabled) {
    if (!jobs) {
      items.push({
        severity: "critical",
        code: "scheduler_off",
        title: "Scheduler spento",
        detail: "Il servizio è in modalità live ma nessun poll periodico o trigger esterno è attivo.",
        remedy: "Riavvia il processo oppure configura il trigger esterno con POLL_SECRET.",
      });
    } else if (!hasJobPoll) {
      items.push({
        severity: "warning",
        code: "no_external_poll_yet",
        title: "Scheduler interno spento, nessun poll esterno ancora ricevuto",
        detail:
          "Il deployment usa il trigger esterno, ma non è ancora arrivato un POST /internal/poll " +
          "né un /check_now da Telegram.",
        remedy: "Verifica la macchina schedulata che chiama /internal/poll con reason=external.",
      });
    }
  }

  if (lastError) {
    items.push({
      severity: "critical",
      code: "last_poll_error",
      title: "L'ultimo ciclo è fallito",
      detail: lastError.slice(0, 400),
      remedy: "Verifica SEC_USER_AGENT, raggiungibilità di sec.gov e i log EDGAR.",
    });
  }

  if (last && !last.skipped) {
    if (last.purchases === 0) {
      items.push({
        severity: "warning",
        code: "no_purchases_last_poll",
        title: "L'ultimo poll non ha trovato acquisti",
        detail:
          "Nessun Form 4 con codice P normalizzato nell'ultima finestra. " +
          "Può essere un giorno senza acquisti, oppure un problema di feed o di parsing.",
        remedy: "Avvia un backfill su un intervallo noto per verificare il percorso EDGAR.",
      });
    } else if (last.newCandidates === 0 && last.newSignals === 0) {
      items.push({
        severity: "warning",
        code: "no_rule_hits",
        title: "Acquisti letti, ma nessuna regola è scattata",
        detail:
          `${plural(last.purchases, "acquisto letto", "acquisti letti")} e 0 nuovi candidati. ` +
          `Soglie attuali: cluster ${config.rules.clusterMinInsiders} insider / ` +
          `$${config.rules.minTotal.toLocaleString("en-US")} in ${config.rules.clusterDays} giorni, ` +
          `singolo acquisto $${config.rules.bigTrade.toLocaleString("en-US")}.`,
        remedy: "Confronta gli acquisti recenti con le soglie, oppure allarga la finestra.",
      });
    }
    if (last.errors.length > 0) {
      items.push({
        severity: "warning",
        code: "last_poll_partial",
        title: "L'ultimo poll ha registrato errori parziali",
        detail: last.errors.slice(0, 5).join(" · ").slice(0, 500),
        remedy: "Apri i log del processo per il dettaglio del singolo filing o connettore.",
      });
    }
  }

  if (stats.purchases === 0) {
    items.push({
      severity: "warning",
      code: "no_purchases_stored",
      title: "Nessun acquisto in archivio",
      detail: "La tabella purchases è vuota: il database non ha mai visto un Form 4 di acquisto.",
      remedy: "Esegui un backfill da una data precedente nella sezione Cattura.",
    });
  } else if (stats.candidates === 0) {
    items.push({
      severity: "warning",
      code: "no_candidates",
      title: "Acquisti presenti, nessun candidato",
      detail:
        `${plural(stats.purchases, "acquisto in archivio", "acquisti in archivio")} ma nessun ` +
        "candidato creato dalle regole deterministiche.",
      remedy: "Controlla le soglie in Configurazione e la distribuzione degli acquisti recenti.",
    });
  }

  if (pending > 0) {
    items.push({
      severity: "info",
      code: "pending_candidates",
      title: `${plural(pending, "candidato in attesa", "candidati in attesa")}`,
      detail:
        `Il triage elabora al massimo ${config.agent.triageTopK} candidati per ciclo ` +
        `(soglia ${config.agent.minScore}).`,
      remedy: "Attendi il prossimo ciclo oppure riduci AGENT_TRIAGE_MAX_CANDIDATES.",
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
      title: "Tutti i candidati sono stati scartati dal triage",
      detail: reasons || `${plural(rejected, "candidato scartato", "candidati scartati")}.`,
      remedy:
        "Il modello o il fallback hanno escluso i candidati. Controlla le motivazioni qui sotto " +
        "e valuta AGENT_MIN_SCORE o la qualità delle notizie.",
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
      title: "Nessuna decisione finale registrata",
      detail: "I candidati non hanno ancora raggiunto la fase decisionale.",
      remedy: "Verifica che il triage selezioni almeno un candidato e che i connettori non blocchino.",
    });
  }

  const telegram = connectors["telegram"];
  if (telegram && telegram.status !== "ready" && !config.mockMode) {
    items.push({
      severity: "warning",
      code: "telegram_not_ready",
      title: "Telegram non è operativo",
      detail: telegram.detail,
      remedy: "Imposta TELEGRAM_CHAT_ID e TELEGRAM_BOT_TOKEN oppure TELEGRAM_GATEWAY_URL.",
    });
  }

  const failedDeliveries = deliveryCount(counts, "failed");
  const skippedDeliveries = deliveryCount(counts, "skipped");
  if (failedDeliveries > 0) {
    items.push({
      severity: "warning",
      code: "delivery_failures",
      title: `${plural(failedDeliveries, "consegna fallita", "consegne fallite")}`,
      detail: "Il segnale è stato salvato, ma Telegram ha rifiutato almeno un chunk.",
      remedy: "Controlla i messaggi nella sezione Messaggi e i log del connettore.",
    });
  }
  if (skippedDeliveries > 0 && alerts > 0) {
    items.push({
      severity: "info",
      code: "deliveries_skipped",
      title: `${plural(skippedDeliveries, "consegna saltata", "consegne saltate")}`,
      detail: "Le consegne saltate includono i replay storici con invio Telegram disattivato.",
    });
  }

  const exa = connectors["exa"];
  if (exa && exa.status === "disabled") {
    items.push({
      severity: "info",
      code: "exa_disabled",
      title: "Arricchimento notizie disattivato",
      detail: "Exa non è configurato: il triage usa il fallback deterministico.",
    });
  }
  if (!llm.enabled) {
    items.push({
      severity: "info",
      code: "llm_disabled",
      title: "Modello assente: fallback deterministico",
      detail: `LLM: ${llm.statusText}. Triage e decisione restano possibili con le euristiche.`,
    });
  }

  if (items.length === 0) {
    items.push({
      severity: "ok",
      code: "healthy",
      title: "Nessun blocco evidente",
      detail:
        `Scheduler ${scheduler.enabled ? "attivo" : "spento"}, ` +
        `${plural(stats.purchases, "acquisto", "acquisti")} in archivio, ` +
        `${plural(alerts, "alert pubblicato", "alert pubblicati")}.`,
    });
  }

  const critical = items.filter((item) => item.severity === "critical").length;
  const warnings = items.filter((item) => item.severity === "warning").length;
  const headline =
    critical > 0
      ? `${plural(critical, "problema critico", "problemi critici")} da risolvere`
      : warnings > 0
        ? `${plural(warnings, "avviso", "avvisi")} sul percorso di cattura`
        : "Pipeline senza blocchi evidenti";

  return { ok: critical === 0 && warnings === 0, headline, items };
}
