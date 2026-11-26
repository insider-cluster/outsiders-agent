/**
 * News research: query planning and relevance filtering.
 *
 * Both steps are model-assisted but never model-dependent. Query planning falls
 * back to deterministic templates and relevance filtering falls back to a
 * keyword match against ticker, issuer and insider names. The model never sees
 * or produces a URL: it can only reference the numeric indexes we provided.
 */

import { z } from "zod";

import type { LlmClient } from "./llm.ts";
import type { Logger } from "../logger.ts";
import type { NewsItem, SignalEvent } from "../rules/types.ts";
import {
  buildNewsSystemPrompt,
  buildNewsUserPrompt,
  buildQuerySystemPrompt,
  buildQueryUserPrompt,
} from "./prompt.ts";

export const queryPlanSchema = z.object({
  queries: z.array(z.string()).min(1).max(20),
});

export const newsSelectionSchema = z.object({
  relevant: z
    .array(
      z.object({
        index: z.number().int().min(0),
        relevance: z.number().min(0).max(100),
        reason: z.string().min(1).max(300),
      }),
    )
    .max(20),
  dropped: z
    .array(
      z.object({
        index: z.number().int().min(0),
        reason: z.string().min(1).max(300),
      }),
    )
    .max(30),
});

export type NewsSelectionOutput = z.infer<typeof newsSelectionSchema>;

export interface NewsDeps {
  llm: LlmClient;
  logger: Logger;
}

export interface QueryPlan {
  queries: string[];
  fallback: boolean;
}

export interface SelectedNews extends NewsItem {
  relevance: number;
  reason: string;
}

export interface DroppedNews {
  index: number;
  title: string;
  url: string;
  reason: string;
}

export interface NewsSelection {
  selected: SelectedNews[];
  dropped: DroppedNews[];
  fallback: boolean;
}

const MAX_QUERY_LENGTH = 120;
const MAX_QUERIES = 3;
const MAX_RESULTS = 10;
const MAX_RELEVANT = 3;

function cleanQuery(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_LENGTH);
}

export function fallbackQueries(event: SignalEvent): string[] {
  const ticker = event.ticker.trim().toUpperCase();
  const issuer = event.issuer_name.trim();
  const candidates = [
    ticker ? `${ticker} insider buying SEC Form 4` : "",
    issuer ? `${issuer} insider buying` : "",
    ticker && issuer ? `${ticker} ${issuer} SEC Form 4 insider` : "",
  ];
  return [...new Set(candidates.map(cleanQuery).filter((query) => query.length > 0))].slice(
    0,
    MAX_QUERIES,
  );
}

export async function planQueries(
  event: SignalEvent,
  deps: NewsDeps,
): Promise<QueryPlan> {
  const fallback = (): QueryPlan => ({ queries: fallbackQueries(event), fallback: true });
  if (!deps.llm.enabled) return fallback();

  const completion = await deps.llm.completeJson(
    {
      system: buildQuerySystemPrompt(),
      user: buildQueryUserPrompt({
        ticker: event.ticker,
        issuer_name: event.issuer_name,
        kind: event.kind,
        insider_names: event.members.slice(0, 5).map((member) => member.ownerName),
        reasons: event.reasons.slice(0, 5),
      }),
    },
    queryPlanSchema,
    { timeoutMs: 15_000, maxTokens: 300 },
  );
  if (!completion.value) {
    deps.logger.warn("query planning failed, using templates", {
      ticker: event.ticker,
      error: completion.error ?? "no_value",
    });
    return fallback();
  }

  const seen = new Set<string>();
  const queries: string[] = [];
  for (const raw of completion.value.queries) {
    const query = cleanQuery(raw);
    const key = query.toLowerCase();
    if (!query || seen.has(key)) continue;
    seen.add(key);
    queries.push(query);
    if (queries.length >= MAX_QUERIES) break;
  }
  return queries.length > 0 ? { queries, fallback: false } : fallback();
}

function keywordTerms(event: SignalEvent): Array<{ term: string; weight: number }> {
  const terms = new Map<string, number>();
  const add = (value: string, weight: number): void => {
    const clean = value.toLowerCase().replace(/[^a-z0-9.$-]/g, "").trim();
    if (clean.length < 3) return;
    terms.set(clean, Math.max(terms.get(clean) ?? 0, weight));
  };
  add(event.ticker, 4);
  for (const word of event.issuer_name.split(/\s+/)) add(word, 2);
  for (const member of event.members) {
    for (const word of member.ownerName.split(/\s+/)) add(word, 1);
  }
  return [...terms.entries()].map(([term, weight]) => ({ term, weight }));
}

/**
 * Deterministic keyword filter: ticker, issuer words and insider names are
 * matched against title plus snippet. Results with no match are dropped.
 */
export function selectRelevantFallback(
  event: SignalEvent,
  results: readonly NewsItem[],
): NewsSelection {
  const terms = keywordTerms(event);
  const scored: Array<{ index: number; relevance: number; matched: string[] }> = [];
  results.slice(0, MAX_RESULTS).forEach((item, index) => {
    const text = `${item.title} ${item.snippet ?? ""}`.toLowerCase();
    const matched = terms.filter(({ term }) => text.includes(term));
    if (matched.length === 0) return;
    const score = matched.reduce((sum, entry) => sum + entry.weight, 0);
    scored.push({
      index,
      relevance: Math.max(0, Math.min(100, 50 + score * 10)),
      matched: matched.map((entry) => entry.term),
    });
  });
  scored.sort((a, b) => b.relevance - a.relevance || a.index - b.index);
  const chosen = scored.slice(0, MAX_RELEVANT);
  const chosenIndexes = new Set(chosen.map((entry) => entry.index));
  const usedUrls = new Set<string>();
  const selected: SelectedNews[] = [];
  for (const entry of chosen) {
    const item = results[entry.index];
    if (!item) continue;
    const url = item.url.toLowerCase();
    if (usedUrls.has(url)) continue;
    usedUrls.add(url);
    selected.push({
      ...item,
      relevance: entry.relevance,
      reason: `fallback deterministico: keyword ${entry.matched.slice(0, 4).join(", ")}`,
    });
  }
  const dropped: DroppedNews[] = [];
  results.slice(0, MAX_RESULTS).forEach((item, index) => {
    if (chosenIndexes.has(index)) return;
    dropped.push({
      index,
      title: item.title,
      url: item.url,
      reason: "fallback deterministico: nessuna keyword rilevante",
    });
  });
  return { selected, dropped, fallback: true };
}

/**
 * Ask the model which of the provided results are relevant. Indexes are
 * validated against the input, deduplicated, and capped at three; URLs always
 * come from the connector, never from the model.
 */
export async function selectRelevant(
  event: SignalEvent,
  results: readonly NewsItem[],
  deps: NewsDeps,
): Promise<NewsSelection> {
  const limited = results.slice(0, MAX_RESULTS);
  if (limited.length === 0) return { selected: [], dropped: [], fallback: false };
  if (!deps.llm.enabled) return selectRelevantFallback(event, limited);

  const completion = await deps.llm.completeJson(
    {
      system: buildNewsSystemPrompt(),
      user: buildNewsUserPrompt({
        ticker: event.ticker,
        issuer_name: event.issuer_name,
        insider_names: event.members.slice(0, 5).map((member) => member.ownerName),
        results: limited.map((item, index) => ({
          index,
          title: item.title,
          snippet: item.snippet ?? "",
          source: item.source,
          published_at: item.publishedDate,
        })),
      }),
    },
    newsSelectionSchema,
    { timeoutMs: 20_000, maxTokens: 800 },
  );
  if (!completion.value) {
    deps.logger.warn("news filter failed, using keyword fallback", {
      ticker: event.ticker,
      error: completion.error ?? "no_value",
    });
    return selectRelevantFallback(event, limited);
  }

  const valid = new Set(limited.map((_, index) => index));
  const seenIndexes = new Set<number>();
  const droppedSeen = new Set<number>();
  const droppedReasons = new Map<number, string>();
  for (const entry of completion.value.dropped) {
    if (!valid.has(entry.index) || droppedSeen.has(entry.index)) continue;
    droppedSeen.add(entry.index);
    droppedReasons.set(entry.index, entry.reason);
  }

  const selected: SelectedNews[] = [];
  const selectedIndexes = new Set<number>();
  const usedUrls = new Set<string>();
  for (const entry of completion.value.relevant) {
    if (!valid.has(entry.index)) continue;
    if (seenIndexes.has(entry.index)) continue;
    if (selected.length >= MAX_RELEVANT) break;
    seenIndexes.add(entry.index);
    const item = limited[entry.index];
    if (!item) continue;
    const url = item.url.toLowerCase();
    if (usedUrls.has(url)) continue;
    usedUrls.add(url);
    selectedIndexes.add(entry.index);
    selected.push({
      ...item,
      relevance: Math.round(entry.relevance),
      reason: entry.reason,
    });
  }

  // If the model referenced no valid index, the whole answer is unusable.
  if (selected.length === 0) {
    deps.logger.warn("news filter returned no valid index, using keyword fallback", {
      ticker: event.ticker,
    });
    return selectRelevantFallback(event, limited);
  }

  const dropped: DroppedNews[] = [];
  limited.forEach((item, index) => {
    if (selectedIndexes.has(index)) return;
    dropped.push({
      index,
      title: item.title,
      url: item.url,
      reason: droppedReasons.get(index) ?? "non selezionato dal filtro notizie",
    });
  });
  return { selected, dropped, fallback: false };
}
