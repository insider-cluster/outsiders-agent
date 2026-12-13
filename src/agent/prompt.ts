/**
 * Prompts for the optional explanation model.
 *
 * The model only explains a signal that the deterministic rules already
 * accepted. It must not invent numbers, give investment advice, or produce a
 * price target. Output is English because it is published on the channel.
 */

import type {
  NewsItem,
  ReasonCode,
  SignalEvent,
  SimilarSignal,
} from "../rules/types.ts";

export interface PromptInput {
  event: SignalEvent;
  news: NewsItem[];
  similar: SimilarSignal[];
}

export const TASK_TAGS = {
  explain: "[TASK:EXPLAIN]",
  triage: "[TASK:TRIAGE]",
  queries: "[TASK:QUERIES]",
  news: "[TASK:NEWS]",
  decision: "[TASK:DECISION]",
} as const;

export function templateExplanation(event: SignalEvent): string {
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

export function buildSystemPrompt(): string {
  return [
    TASK_TAGS.explain,
    "You are an analyst explaining US insider buying signals.",
    "Write in English, in 2 or 3 sentences, with a sober and factual tone.",
    "Use only the supplied data: do not invent prices, dates, names or reasons.",
    "Do not give investment advice, price targets or forecasts.",
    "Explain why the signal matters and what to check in the SEC filing.",
    "Do not repeat the whole summary: add useful context.",
  ].join(" ");
}

export function buildUserPrompt(input: PromptInput): string {
  const { event, news, similar } = input;
  const payload = {
    ticker: event.ticker,
    issuer: event.issuer_name,
    kind: event.kind,
    priority: event.priority,
    score: event.score,
    insider_count: event.insider_count,
    total_value_usd: event.total_value,
    window_days: event.window_days,
    reasons: event.reasons,
    members: event.members.slice(0, 8).map((member) => ({
      name: member.ownerName,
      role: member.role,
      value_usd: member.value,
      last_purchase: member.lastDate,
    })),
    news: news.slice(0, 3).map((item) => item.title),
    similar_signals: similar.slice(0, 3).map((item) => ({
      ticker: item.ticker,
      score: item.score,
    })),
    sec_url: event.sec_url,
  };
  return [
    "Explain this signal in English, without operational advice:",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

export interface TriagePromptCandidate {
  candidate_id: string;
  ticker: string;
  issuer_name: string;
  kind: string;
  base_score: number;
  weighted_score: number;
  reason_codes: ReasonCode[];
  insider_count: number;
  total_value: number;
  reasons: string[];
}

export function buildTriageSystemPrompt(topK: number, maxScore: number): string {
  return [
    TASK_TAGS.triage,
    "You are the triage for an agent that tracks US insider buying.",
    `Pick at most ${topK} candidates to investigate, using only the supplied data.`,
    `The deterministic reference threshold is ${maxScore}: it is not mandatory, but a candidate below the threshold should be picked only with an explicit reason.`,
    "Do not invent candidates, tickers, numbers or news. Do not give investment advice or price targets.",
    'Reply ONLY with JSON: {"selected":[{"candidate_id":"...","expected_value":0-100,"reason":"..."}],"rejected":[{"candidate_id":"...","reason":"..."}]}.',
    "Every candidate_id must exist in the list and appear exactly once.",
  ].join(" ");
}

export function buildTriageUserPrompt(candidates: readonly TriagePromptCandidate[]): string {
  return JSON.stringify({ candidates }, null, 2);
}

export interface QueryPromptInput {
  ticker: string;
  issuer_name: string;
  kind: string;
  insider_names: string[];
  reasons: string[];
}

export function buildQuerySystemPrompt(): string {
  return [
    TASK_TAGS.queries,
    "Generate up to 3 web search queries to verify the context of an insider purchase.",
    "Each query must be under 120 characters, in English, and mention the ticker or issuer.",
    "Do not invent URLs, do not include personal data and do not ask for generic news.",
    'Reply ONLY with JSON: {"queries":["...","..."]}.',
  ].join(" ");
}

export function buildQueryUserPrompt(input: QueryPromptInput): string {
  return JSON.stringify(input, null, 2);
}

export interface NewsPromptResult {
  index: number;
  title: string;
  snippet: string;
  source: string;
  published_at: string;
}

export function buildNewsSystemPrompt(): string {
  return [
    TASK_TAGS.news,
    "You are a news filter for an insider buying signal.",
    "Evaluate ONLY the supplied results, using only their numeric index.",
    "Do not invent URLs, titles, dates or sources. Discard anything unrelated to the issuer or insider.",
    "At most 3 relevant results. Do not give investment advice.",
    'Reply ONLY with JSON: {"relevant":[{"index":0,"relevance":0-100,"reason":"..."}],"dropped":[{"index":1,"reason":"..."}]}.',
  ].join(" ");
}

export function buildNewsUserPrompt(input: {
  ticker: string;
  issuer_name: string;
  insider_names: string[];
  results: NewsPromptResult[];
}): string {
  return JSON.stringify(input, null, 2);
}

export interface DecisionPromptInput {
  ticker: string;
  issuer_name: string;
  kind: string;
  insider_count: number;
  total_value: number;
  base_score: number;
  weighted_score: number;
  reason_codes: ReasonCode[];
  reasons: string[];
  news: Array<{ title: string; source: string; relevance: number }>;
  weights: Record<string, number>;
  thresholds: {
    alert_min_confidence: number;
    watchlist_min_confidence: number;
    alert_score: number;
    watchlist_score: number;
  };
  sec_url: string;
}

export function buildDecisionSystemPrompt(): string {
  return [
    TASK_TAGS.decision,
    "You are the final decision maker for an intelligence agent on public SEC data.",
    "Choose alert, watchlist or silence. Alert means Telegram delivery, watchlist means monitoring only, silence means no signal.",
    "The rationale must be in English, at most 400 characters, and use ONLY the supplied data.",
    "Do not invent numbers, news or causes. Do not give investment advice, forecasts or price targets.",
    'Reply ONLY with JSON: {"action":"alert|watchlist|silence","priority":"HIGH|MEDIUM|LOW","confidence":0-100,"rationale":"..."}.',
  ].join(" ");
}

export function buildDecisionUserPrompt(input: DecisionPromptInput): string {
  return JSON.stringify(input, null, 2);
}
