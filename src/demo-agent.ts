/**
 * End-to-end demo of the agent decision layer.
 *
 * Five fictional candidates exercise the whole flow offline: triage selects
 * four, Exa returns deterministic fixtures, the final decision produces at
 * least one alert, one watchlist and one silence, realized returns update the
 * reason-code weights, and a second round produces no duplicates.
 *
 * Run with `npm run demo:agent`. The module is also imported by tests.
 */

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

import { ConfigError, loadConfig } from "./config.ts";
import type { AppConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import type { Logger } from "./logger.ts";
import type { AgentDb } from "./db-interface.ts";
import { PostgresDb } from "./db-pg.ts";
import type { AgentDecisionRow, CandidateRow, EvalRow, WeightRow } from "./db-records.ts";
import { SignalBus } from "./bus.ts";
import { createConnectors } from "./connectors/base.ts";
import { createLlm } from "./agent/llm.ts";
import { AgentLoop } from "./agent/loop.ts";
import type { TriageSummary } from "./agent/triage.ts";
import { applyFeedback, formatWeightTable } from "./agent/weights.ts";
import type { FeedbackResult } from "./agent/weights.ts";
import type { ReasonCode, SignalEvent, SignalKind } from "./rules/types.ts";

interface DemoCandidateInput {
  ticker: string;
  issuer: string;
  issuerCik: string;
  kind: SignalKind;
  baseScore: number;
  totalValue: number;
  reasonCodes: ReasonCode[];
  reasons: string[];
  members: Array<{ ownerCik: string; ownerName: string; role: string; value: number }>;
  accession: string;
}

const DEMO_INPUTS: DemoCandidateInput[] = [
  {
    ticker: "ACMR",
    issuer: "Acme Robotics Corp.",
    issuerCik: "0001234567",
    kind: "cluster_usa",
    baseScore: 85,
    totalValue: 900_000,
    reasonCodes: ["cluster", "top_role", "first_buy_12m"],
    reasons: [
      "cluster of 3 insiders buying in the last 5 days",
      "first purchase in at least 12 months",
      "company leadership is buying",
    ],
    members: [
      { ownerCik: "0007654321", ownerName: "Jane Q. Doe", role: "Chief Executive Officer", value: 300_000 },
      { ownerCik: "0007654322", ownerName: "Marco Rossi", role: "Director", value: 300_000 },
      { ownerCik: "0007654323", ownerName: "Lin Chen", role: "Chief Financial Officer", value: 300_000 },
    ],
    accession: "0001-26-000001",
  },
  {
    ticker: "NOVA",
    issuer: "Nova Grid Systems Inc.",
    issuerCik: "0009876543",
    kind: "single_usa",
    baseScore: 65,
    totalValue: 1_200_000,
    reasonCodes: ["single_big", "top_role", "big_trade"],
    reasons: [
      "single purchase of $1.2M by a relevant insider",
      "company leadership is buying",
      "purchase above $1 million",
    ],
    members: [
      { ownerCik: "0007654330", ownerName: "Paolo Bianchi", role: "Chief Financial Officer", value: 1_200_000 },
    ],
    accession: "0001-26-000004",
  },
  {
    ticker: "ORBT",
    issuer: "Orbit Materials Inc.",
    issuerCik: "0002222222",
    kind: "cluster_usa",
    baseScore: 52,
    totalValue: 650_000,
    reasonCodes: ["cluster", "big_trade"],
    reasons: [
      "cluster of 2 insiders buying in the last 5 days",
      "purchase above $1 million",
    ],
    members: [
      { ownerCik: "0007654340", ownerName: "Sara Conti", role: "Director", value: 400_000 },
      { ownerCik: "0007654341", ownerName: "Elena Fabbri", role: "Director", value: 250_000 },
    ],
    accession: "0001-26-000005",
  },
  {
    ticker: "VRTX",
    issuer: "Vertex Micro Devices Inc.",
    issuerCik: "0003333333",
    kind: "single_usa",
    baseScore: 38,
    totalValue: 400_000,
    reasonCodes: ["single_big"],
    reasons: ["single purchase of $400k by a relevant insider"],
    members: [
      { ownerCik: "0007654350", ownerName: "David Kim", role: "Director", value: 400_000 },
    ],
    accession: "0001-26-000006",
  },
  {
    ticker: "HELX",
    issuer: "Helix Labs Inc.",
    issuerCik: "0004444444",
    kind: "single_usa",
    baseScore: 20,
    totalValue: 120_000,
    reasonCodes: ["single_big"],
    reasons: ["single purchase of $120k by a relevant insider"],
    members: [
      { ownerCik: "0007654360", ownerName: "Anna Verdi", role: "Director", value: 120_000 },
    ],
    accession: "0001-26-000007",
  },
];

function eventIdFor(ticker: string): string {
  return createHash("sha1").update(`agent-demo:${ticker}`, "utf8").digest("hex").slice(0, 32);
}

function secUrlFor(issuerCik: string, accession: string): string {
  const cik = issuerCik.replace(/^0+/, "");
  return (
    `https://www.sec.gov/Archives/edgar/data/${cik}/` +
    `${accession.replace(/-/g, "")}/${accession}.txt`
  );
}

export function demoSignalEvent(input: DemoCandidateInput, now: Date): SignalEvent {
  const eventId = eventIdFor(input.ticker);
  return {
    event_id: eventId,
    generated_at: now.toISOString(),
    kind: input.kind,
    source: "sec_form4",
    market: "US",
    currency: "USD",
    ticker: input.ticker,
    issuer_cik: input.issuerCik,
    issuer_name: input.issuer,
    window_days: 5,
    insider_count: input.members.length,
    total_value: input.totalValue,
    min_insiders: 2,
    min_total: 500_000,
    trigger_owner_name: input.members[0]?.ownerName ?? "Insider",
    trigger_value: input.members[0]?.value ?? 0,
    members: input.members.map((member) => ({
      ownerCik: member.ownerCik,
      ownerName: member.ownerName,
      role: member.role,
      value: member.value,
      lastDate: now.toISOString().slice(0, 10),
      accession: input.accession,
    })),
    reasons: input.reasons,
    reason_codes: input.reasonCodes,
    score: input.baseScore,
    priority: input.baseScore >= 70 ? "HIGH" : input.baseScore >= 45 ? "MEDIUM" : "LOW",
    title: `$${input.ticker} · ${input.issuer}`,
    summary:
      `${input.members.length} insider${input.members.length === 1 ? "" : "s"} at ${input.issuer} bought shares for ` +
      `${input.totalValue.toLocaleString("en-US")} USD.`,
    accession: input.accession,
    sec_url: secUrlFor(input.issuerCik, input.accession),
    trade_date: now.toISOString().slice(0, 10),
  };
}

export async function insertAgentDemoCandidates(
  db: Pick<AgentDb, "insertCandidate" | "pendingCandidates">,
  now: Date,
): Promise<{ candidates: CandidateRow[]; signals: SignalEvent[] }> {
  const signals = DEMO_INPUTS.map((input) => demoSignalEvent(input, now));
  for (const signal of signals) {
    await db.insertCandidate({
      event: signal,
      baseScore: signal.score,
      weightedScore: signal.score,
      reasonCodes: signal.reason_codes ?? [],
      accession: signal.accession,
      tradeDate: signal.trade_date,
      filed: signal.trade_date ?? "",
      status: "pending",
    });
  }
  const ids = new Set(signals.map((signal) => signal.event_id));
  const candidates = (await db.pendingCandidates(20)).filter((candidate) => ids.has(candidate.eventId));
  return { candidates, signals };
}

export interface AgentDemoOptions {
  db: AgentDb;
  logger?: Logger;
  now?: Date;
}

export interface AgentDemoResult {
  candidates: CandidateRow[];
  triage: TriageSummary;
  decisions: AgentDecisionRow[];
  signals: SignalEvent[];
  weightsBefore: WeightRow[];
  weightsAfter: WeightRow[];
  feedback: FeedbackResult;
  evals: { positive: EvalRow; negative: EvalRow };
  secondRound: {
    before: number;
    after: number;
    pending: number;
    triageSelected: number;
    duplicateInsert: boolean;
    decisionsBefore: number;
    decisionsAfter: number;
  };
}

export interface AgentDemoRun {
  config: AppConfig;
  db: AgentDb;
  loop: AgentLoop;
  result: AgentDemoResult;
}

/**
 * Run the complete demo. Feedback is intentionally disabled during the first
 * pipeline, then applied manually on two controlled evaluations (one positive,
 * one negative) so the weight table has an explainable before/after.
 */
export async function runAgentDemo(options: AgentDemoOptions): Promise<AgentDemoRun> {
  const { db } = options;
  const now = options.now ?? new Date();
  const config = loadConfig({
    ...process.env,
    MOCK_MODE: "true",
    LOG_LEVEL: options.logger ? "error" : "warn",
    AGENT_ENABLED: "true",
    AGENT_TRIAGE_TOP_K: "5",
    AGENT_TRIAGE_MAX_CANDIDATES: "20",
    AGENT_MIN_SCORE: "45",
    AGENT_ALERT_MIN_CONFIDENCE: "65",
    AGENT_WATCHLIST_MIN_CONFIDENCE: "40",
    AGENT_FEEDBACK_ENABLED: "false",
    AGENT_FEEDBACK_HORIZON: "20",
    AGENT_FEEDBACK_MIN_SAMPLES: "1",
    AGENT_LEARNING_RATE: "0.05",
    AGENT_WEIGHT_MIN: "0.5",
    AGENT_WEIGHT_MAX: "2.0",
  });
  const logger = options.logger ?? createLogger("error");
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: null });

  const { candidates } = await insertAgentDemoCandidates(db, now);
  const weightsBefore = await db.weightRows();
  const triage = await loop.triagePending();
  const decisionsBeforeFeedback = (await db.listDecisions(500)).length;

  const alertOutcome = triage.outcomes.find((outcome) => outcome.signalStatus === "alert");
  const watchOutcome = triage.outcomes.find((outcome) => outcome.signalStatus === "watchlist");
  if (!alertOutcome || !watchOutcome) {
    throw new Error("demo expected at least one alert and one watchlist outcome");
  }
  const horizon = config.agent.feedbackHorizon;
  const evaluatedAt = now.toISOString();
  const entryDate = now.toISOString().slice(0, 10);
  const positiveEval: EvalRow = {
    eventId: alertOutcome.eventId,
    ticker: alertOutcome.ticker,
    horizon,
    entryDate,
    entryPrice: 100,
    returnPct: 0.1,
    spyReturnPct: 0.02,
    excessPct: 0.08,
    source: "synthetic",
    evaluatedAt,
  };
  const negativeEval: EvalRow = {
    eventId: watchOutcome.eventId,
    ticker: watchOutcome.ticker,
    horizon,
    entryDate,
    entryPrice: 50,
    returnPct: -0.04,
    spyReturnPct: 0.02,
    excessPct: -0.06,
    source: "synthetic",
    evaluatedAt,
  };
  await db.upsertEvals([positiveEval, negativeEval]);
  // The pipeline already evaluated every alert/watchlist with synthetic data.
  // Mark all other pairs as applied so the demo weight table depends only on
  // the two controlled evaluations above.
  for (const outcome of triage.outcomes) {
    if (outcome.eventId === positiveEval.eventId || outcome.eventId === negativeEval.eventId) {
      continue;
    }
    if (outcome.signalStatus === "alert" || outcome.signalStatus === "watchlist") {
      await db.markFeedbackApplied(outcome.eventId, horizon);
    }
  }
  const feedbackConfig: AppConfig = {
    ...config,
    agent: { ...config.agent, feedbackEnabled: true },
  };
  const feedback = await applyFeedback(horizon, {
    config: feedbackConfig,
    db,
    logger,
  });
  const weightsAfter = await db.weightRows();

  const sampleSignal = triage.outcomes.find((outcome) => outcome.signalStatus === "alert");
  if (!sampleSignal) throw new Error("demo expected an alert candidate for dedupe check");
  const sampleCandidate = await db.getCandidate(sampleSignal.eventId);
  if (!sampleCandidate) throw new Error("demo candidate missing");
  const duplicateInsert = await db.insertCandidate({
    event: sampleCandidate.event,
    baseScore: sampleCandidate.baseScore,
    weightedScore: sampleCandidate.weightedScore,
    reasonCodes: sampleCandidate.reasonCodes,
    accession: sampleCandidate.accession,
  });

  const signalsBefore = await db.signalCount();
  const secondTriage = await loop.triagePending();
  const signalsAfter = await db.signalCount();
  const decisions = await db.listDecisions(500);

  const result: AgentDemoResult = {
    candidates,
    triage,
    decisions,
    signals: await db.listSignals(50),
    weightsBefore,
    weightsAfter,
    feedback,
    evals: { positive: positiveEval, negative: negativeEval },
    secondRound: {
      before: signalsBefore,
      after: signalsAfter,
      pending: (await db.pendingCandidates(20)).length,
      triageSelected: secondTriage.selected,
      duplicateInsert,
      decisionsBefore: decisionsBeforeFeedback,
      decisionsAfter: decisions.length,
    },
  };
  return { config, db, loop, result };
}

function formatCandidateRow(candidate: CandidateRow): string {
  const reasons = candidate.event.reasons.slice(0, 2).join("; ");
  return (
    `${candidate.event.ticker.padEnd(5)} ${String(candidate.baseScore).padStart(3)} ` +
    `${candidate.eventId.slice(0, 8)}  [${candidate.reasonCodes.join(",")}]  ${reasons}`
  );
}

function formatDecisionTable(decisions: readonly AgentDecisionRow[]): string {
  const finals = decisions.filter((decision) => decision.stage === "final");
  return finals
    .map(
      (decision) =>
        `${(decision.ticker || "·").padEnd(5)} ${decision.action.padEnd(9)} ` +
        `${decision.priority.padEnd(5)} conf=${String(decision.confidence).padStart(3)}  ` +
        `${decision.rationale.slice(0, 110)}`,
    )
    .join("\n");
}

async function main(): Promise<void> {
  const { databaseUrl } = loadConfig({ ...process.env, MOCK_MODE: "true" });
  if (!databaseUrl) throw new ConfigError(["DATABASE_URL: provide a PostgreSQL database for the demo"]);
  const logger = createLogger("error");
  const db = await PostgresDb.openTemporary(databaseUrl, logger);
  try {
    const { result } = await runAgentDemo({ db, logger });
    console.log("Outsiders agent · decision pipeline demo · MOCK_MODE=true");
    console.log("Synthetic data, no network calls.");
    console.log("");
    console.log("1) Incoming candidates");
    console.log("-".repeat(78));
    for (const candidate of result.candidates) console.log(formatCandidateRow(candidate));
    console.log("");

    console.log("2) Triage");
    console.log("-".repeat(78));
    console.log(
      `considered ${result.triage.considered} · selected ${result.triage.selected} · ` +
        `rejected ${result.triage.rejected} · fallback=${result.triage.fallback}`,
    );
    for (const outcome of result.triage.outcomes) {
      console.log(
        `${outcome.selected ? "SELECTED" : "REJECTED"} ${outcome.ticker} ` +
          `(${outcome.triageReason})`,
      );
    }
    console.log("");

    console.log("3) Queries and news");
    console.log("-".repeat(78));
    for (const outcome of result.triage.outcomes.filter((item) => item.selected)) {
      console.log(`${outcome.ticker} query: ${outcome.queries.join(" | ")}`);
      for (const item of outcome.newsSelected) {
        console.log(`  + [${item.relevance}] ${item.title} — ${item.reason}`);
      }
      for (const item of outcome.newsDropped.slice(0, 3)) {
        console.log(`  - [${item.index}] ${item.title} — ${item.reason}`);
      }
    }
    console.log("");

    console.log("4) Final decisions");
    console.log("-".repeat(78));
    console.log(formatDecisionTable(result.decisions));
    console.log("");

    console.log("5) Simulated returns (20-day horizon)");
    console.log("-".repeat(78));
    console.log(
      `positive ${result.evals.positive.ticker} excess ` +
        `${((result.evals.positive.excessPct ?? 0) * 100).toFixed(1)}%`,
    );
    console.log(
      `negative ${result.evals.negative.ticker} excess ` +
        `${((result.evals.negative.excessPct ?? 0) * 100).toFixed(1)}%`,
    );
    console.log("");

    console.log("6) Weights before/after");
    console.log("-".repeat(78));
    console.log("before:");
    console.log(formatWeightTable(result.weightsBefore));
    console.log("after:");
    console.log(formatWeightTable(result.weightsAfter));
    console.log(
      `applied ${result.feedback.applied} feedback, updated codes ${result.feedback.updatedCodes}`,
    );
    console.log("");

    console.log("7) Second round");
    console.log("-".repeat(78));
    console.log(
      `signals ${result.secondRound.before} -> ${result.secondRound.after} · ` +
        `pending ${result.secondRound.pending} · ` +
        `same event_id reinserted: ${result.secondRound.duplicateInsert ? "DUPLICATE" : "ignored"}`,
    );
    console.log(
      `decisions ${result.secondRound.decisionsBefore} -> ${result.secondRound.decisionsAfter}`,
    );
    console.log("");
    console.log("API: GET /api/decisions?stage=final · GET /api/weights · POST /api/feedback/apply");
  } finally {
    await db.close();
  }
}

const entry = process.argv[1] ? resolve(process.argv[1]) : "";
if (entry && entry === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
}
