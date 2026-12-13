/**
 * Final action decision: alert, watchlist or silence.
 *
 * The model only judges the facts collected by the deterministic pipeline. A
 * confidence guard de-escalates risky alerts, and any model failure falls back
 * to the weighted score thresholds. The rationale is always English, short and
 * limited to the provided data.
 */

import { z } from "zod";

import type { AppConfig } from "../config.ts";
import type { LlmClient } from "./llm.ts";
import type { Logger } from "../logger.ts";
import type { NewsItem, Priority, ReasonCode, SignalEvent } from "../rules/types.ts";
import {
  buildDecisionSystemPrompt,
  buildDecisionUserPrompt,
} from "./prompt.ts";
import { weightFactor } from "./weights.ts";
import type { WeightRow } from "../db-records.ts";

export const ALERT_SCORE = 70;
export const WATCHLIST_SCORE = 45;
export const PROMPT_VERSION = "agent-v1";
const MAX_RATIONALE = 400;

export const decisionSchema = z.object({
  action: z.enum(["alert", "watchlist", "silence"]),
  priority: z.enum(["HIGH", "MEDIUM", "LOW"]),
  confidence: z.number().int().min(0).max(100),
  rationale: z.string().min(1).max(MAX_RATIONALE),
});

export type DecisionOutput = z.infer<typeof decisionSchema>;

export type DecisionAction = DecisionOutput["action"];

export interface FinalDecision {
  action: DecisionAction;
  priority: Priority;
  confidence: number;
  rationale: string;
  fallback: boolean;
  downgraded: boolean;
  originalAction: DecisionAction | null;
  model: string;
  promptVersion: string;
}

export interface DecisionInput {
  event: SignalEvent;
  news: readonly NewsItem[];
  baseScore: number;
  weightedScore: number;
  reasonCodes: readonly ReasonCode[];
  weights: ReadonlyMap<string, WeightRow>;
}

export interface DecisionDeps {
  config: Pick<AppConfig, "agent">;
  llm: LlmClient;
  logger: Logger;
}

export function fallbackPriority(score: number): Priority {
  if (score >= ALERT_SCORE) return "HIGH";
  if (score >= WATCHLIST_SCORE) return "MEDIUM";
  return "LOW";
}

export function fallbackDecision(input: DecisionInput): FinalDecision {
  const score = input.weightedScore;
  const action: DecisionAction =
    score >= ALERT_SCORE ? "alert" : score >= WATCHLIST_SCORE ? "watchlist" : "silence";
  return {
    action,
    priority: fallbackPriority(score),
    confidence: Math.max(0, Math.min(100, Math.round(score))),
    rationale:
      `deterministic fallback: weighted score ${score}/100; ` +
      `alert threshold ${ALERT_SCORE}, watchlist ${WATCHLIST_SCORE}.`,
    fallback: true,
    downgraded: false,
    originalAction: null,
    model: "deterministic",
    promptVersion: PROMPT_VERSION,
  };
}

function safeRationale(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_RATIONALE);
}

function downgrade(
  output: DecisionOutput,
  config: AppConfig["agent"],
): { action: DecisionAction; priority: Priority; downgraded: boolean; note: string } {
  let action = output.action;
  let priority = output.priority;
  let downgraded = false;
  let note = "";
  if (action === "alert" && output.confidence < config.alertMinConfidence) {
    action = "watchlist";
    downgraded = true;
    note =
      ` Downgraded from alert to watchlist: confidence ${output.confidence} ` +
      `below the threshold ${config.alertMinConfidence}.`;
  }
  if (output.confidence < config.watchlistMinConfidence) {
    if (action !== "silence") {
      action = "silence";
      downgraded = true;
      note =
        ` Downgraded to silence: confidence ${output.confidence} ` +
        `below the threshold ${config.watchlistMinConfidence}.`;
    }
  }
  if (action === "silence") priority = "LOW";
  if (action === "watchlist" && priority === "HIGH") priority = "MEDIUM";
  return { action, priority, downgraded, note };
}

/**
 * Ask the model for a final action, then apply the deterministic confidence
 * guard. Invalid or missing model output uses the weighted-score fallback.
 */
export async function decide(
  input: DecisionInput,
  deps: DecisionDeps,
): Promise<FinalDecision> {
  const { config, llm, logger } = deps;
  if (!llm.enabled) return fallbackDecision(input);

  const weights: Record<string, number> = {};
  for (const code of input.reasonCodes) {
    weights[code] = weightFactor([code], input.weights, config.agent);
  }

  const request = {
    system: buildDecisionSystemPrompt(),
    user: buildDecisionUserPrompt({
      ticker: input.event.ticker,
      issuer_name: input.event.issuer_name,
      kind: input.event.kind,
      insider_count: input.event.insider_count,
      total_value: input.event.total_value,
      base_score: input.baseScore,
      weighted_score: input.weightedScore,
      reason_codes: [...input.reasonCodes],
      reasons: input.event.reasons.slice(0, 5),
      news: input.news.slice(0, 3).map((item) => ({
        title: item.title,
        source: item.source,
        relevance: item.relevance ?? 0,
      })),
      weights,
      thresholds: {
        alert_min_confidence: config.agent.alertMinConfidence,
        watchlist_min_confidence: config.agent.watchlistMinConfidence,
        alert_score: ALERT_SCORE,
        watchlist_score: WATCHLIST_SCORE,
      },
      sec_url: input.event.sec_url,
    }),
  };

  const completion = await llm.completeJson(request, decisionSchema, {
    timeoutMs: 20_000,
    maxTokens: 600,
  });
  if (!completion.value) {
    logger.warn("decision model unavailable, using deterministic fallback", {
      ticker: input.event.ticker,
      error: completion.error ?? "no_value",
    });
    return fallbackDecision(input);
  }

  const output = completion.value;
  const guarded = downgrade(output, config.agent);
  const rationale = safeRationale(`${output.rationale}${guarded.note}`);
  return {
    action: guarded.action,
    priority: guarded.priority,
    confidence: output.confidence,
    rationale,
    fallback: false,
    downgraded: guarded.downgraded,
    originalAction: guarded.downgraded ? output.action : null,
    model: llm.statusText,
    promptVersion: PROMPT_VERSION,
  };
}
