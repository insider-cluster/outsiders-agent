/**
 * Transparent, heuristic reason-code weights.
 *
 * The deterministic rules still decide whether an event exists. Weights only
 * reorder candidates and nudge the final priority: they can never create or
 * delete a signal. A weight is the mean of the positive/negative feedback from
 * realized excess returns versus SPY at one horizon.
 *
 * Learning rule (documented in docs/10-decision-agent.md):
 *   delta = clamp(excess_pct / 10, -1, 1) * AGENT_LEARNING_RATE
 * `excess_pct` is stored as a fraction (0.08 = +8%), so the normalized value
 * is `excessPct * 10`, clamped to [-1, 1].
 *
 * Below AGENT_FEEDBACK_MIN_SAMPLES a code keeps factor 1.0 in the ranking even
 * though its counters and history are already updated. This keeps early noise
 * out of the ordering until there is a minimum sample.
 */

import type { AppConfig } from "../config.ts";
import type { CandidateRow, FeedbackApplication, WeightRow } from "../db-records.ts";
import type { AgentDb } from "../db-interface.ts";
import type { Logger } from "../logger.ts";
import type { ReasonCode } from "../rules/types.ts";

export interface WeightDeps {
  config: Pick<AppConfig, "agent">;
  db: Pick<AgentDb, "weightRows" | "weightMap" | "pendingCandidates" | "updateCandidateWeightedScore" |
    "unappliedEvals" | "reasonCodesForEvent" | "applyFeedbackForEvent">;
  logger: Logger;
}

export interface FeedbackResult {
  applied: number;
  updatedCodes: number;
  horizon: number;
  disabled: boolean;
  changes: FeedbackApplication["changes"];
  weights: WeightRow[];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Current factor for a candidate. With no reason codes the factor is 1.0; with
 * codes, average the weights that reached the minimum sample threshold and use
 * 1.0 for the others.
 */
export function weightFactor(
  codes: readonly ReasonCode[],
  weights: ReadonlyMap<string, WeightRow>,
  config: AppConfig["agent"],
): number {
  if (codes.length === 0) return 1;
  let sum = 0;
  for (const code of codes) {
    const row = weights.get(code);
    if (!row || row.samples < config.feedbackMinSamples) {
      sum += 1;
    } else {
      sum += clamp(row.value, config.weightMin, config.weightMax);
    }
  }
  return clamp(sum / codes.length, config.weightMin, config.weightMax);
}

export function weightedScore(baseScore: number, factor: number): number {
  return clamp(Math.round(baseScore * factor), 0, 100);
}

export function scoreForCandidate(
  candidate: Pick<CandidateRow, "baseScore" | "reasonCodes">,
  weights: ReadonlyMap<string, WeightRow>,
  config: AppConfig["agent"],
): number {
  return weightedScore(candidate.baseScore, weightFactor(candidate.reasonCodes, weights, config));
}

/**
 * Recompute pending candidates with the current weights so a weight update
 * affects the next triage ranking, not only new candidates.
 */
export async function refreshPendingCandidateScores(deps: WeightDeps, filed?: string): Promise<number> {
  const weights = await deps.db.weightMap();
  const pending = await deps.db.pendingCandidates(1_000, filed);
  let updated = 0;
  for (const candidate of pending) {
    const next = scoreForCandidate(candidate, weights, deps.config.agent);
    if (next !== candidate.weightedScore) {
      await deps.db.updateCandidateWeightedScore(candidate.eventId, next);
      updated += 1;
    }
  }
  if (updated > 0) {
    deps.logger.debug("candidate scores refreshed", { updated });
  }
  return updated;
}

/**
 * Apply every not-yet-applied evaluation at `horizon` for alert and watchlist
 * signals. Idempotent thanks to `feedback_applied (event_id, horizon)`.
 */
export async function applyFeedback(horizon: number, deps: WeightDeps): Promise<FeedbackResult> {
  const base: FeedbackResult = {
    applied: 0,
    updatedCodes: 0,
    horizon,
    disabled: !deps.config.agent.feedbackEnabled,
    changes: [],
    weights: [],
  };
  if (!deps.config.agent.feedbackEnabled) {
    base.weights = await deps.db.weightRows();
    return base;
  }

  const rows = await deps.db.unappliedEvals(horizon);
  const touched = new Set<string>();
  for (const row of rows) {
    const codes = await deps.db.reasonCodesForEvent(row.eventId);
    const result = await deps.db.applyFeedbackForEvent({
      eventId: row.eventId,
      horizon,
      excessPct: row.excessPct ?? 0,
      codes,
      learningRate: deps.config.agent.learningRate,
      min: deps.config.agent.weightMin,
      max: deps.config.agent.weightMax,
    });
    if (result.applied) base.applied += 1;
    for (const change of result.changes) touched.add(change.code);
    base.changes.push(...result.changes);
  }
  base.updatedCodes = touched.size;
  base.weights = await deps.db.weightRows();
  if (base.applied > 0) {
    deps.logger.info("weights updated from realized returns", {
      horizon,
      applied: base.applied,
      codes: [...touched],
    });
  }
  return base;
}

/** Format helper used by the demo and tests. */
export function formatWeightTable(rows: readonly WeightRow[]): string {
  if (rows.length === 0) return "no weights available";
  const width = Math.max(...rows.map((row) => row.code.length));
  return rows
    .map(
      (row) =>
        `${row.code.padEnd(width)}  ${row.value.toFixed(3)}  ` +
        `samples=${row.samples}`,
    )
    .join("\n");
}
