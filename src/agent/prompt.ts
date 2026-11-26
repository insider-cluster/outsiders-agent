/**
 * Prompts for the optional explanation model.
 *
 * The model only explains a signal that the deterministic rules already
 * accepted. It must not invent numbers, give investment advice, or produce a
 * price target. Output is Italian because it is published on the channel.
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

export function buildSystemPrompt(): string {
  return [
    TASK_TAGS.explain,
    "Sei un analista che spiega segnali di acquisto di insider statunitensi.",
    "Scrivi in italiano, in 2 o 3 frasi, tono sobrio e fattuale.",
    "Usa solo i dati forniti: non inventare prezzi, date, nomi o motivazioni.",
    "Non dare consigli di investimento, target di prezzo o previsioni.",
    "Spiega perché il segnale è rilevante e cosa controllare nel documento SEC.",
    "Non ripetere l'intero riepilogo: aggiungi contesto utile.",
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
    "Spiega questo segnale in italiano, senza consigli operativi:",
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
    "Sei il triage di un agente che segue acquisti insider statunitensi.",
    `Scegli al massimo ${topK} candidati da approfondire, usando solo i dati forniti.`,
    `La soglia deterministica di riferimento è ${maxScore}: non è un obbligo, ma un candidato sotto soglia va scelto solo con una motivazione esplicita.`,
    "Non inventare candidati, ticker, numeri o notizie. Non dare consigli di investimento né target di prezzo.",
    'Rispondi SOLO con JSON: {"selected":[{"candidate_id":"...","expected_value":0-100,"reason":"..."}],"rejected":[{"candidate_id":"...","reason":"..."}]}.',
    "Ogni candidate_id deve esistere nella lista e comparire una sola volta.",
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
    "Genera fino a 3 query di ricerca web per verificare il contesto di un acquisto insider.",
    "Ogni query deve stare sotto 120 caratteri, essere in inglese e citare ticker o emittente.",
    "Non inventare URL, non inserire dati personali e non chiedere notizie generiche.",
    'Rispondi SOLO con JSON: {"queries":["...","..."]}.',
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
    "Sei un filtro di notizie per un segnale di acquisto insider.",
    "Valuta SOLO i risultati forniti, usando esclusivamente il loro indice numerico.",
    "Non inventare URL, titoli, date o fonti. Scarta ciò che non riguarda l'emittente o l'insider.",
    "Massimo 3 risultati rilevanti. Non dare consigli di investimento.",
    'Rispondi SOLO con JSON: {"relevant":[{"index":0,"relevance":0-100,"reason":"..."}],"dropped":[{"index":1,"reason":"..."}]}.',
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
    "Sei il decisore finale di un agente di intelligence su dati SEC pubblici.",
    "Scegli alert, watchlist o silence. Alert significa consegna Telegram, watchlist solo monitoraggio, silence nessun segnale.",
    "La motivazione deve essere in italiano, massimo 400 caratteri, e usare SOLO i dati forniti.",
    "Non inventare numeri, notizie o cause. Non dare consigli di investimento, previsioni o target di prezzo.",
    'Rispondi SOLO con JSON: {"action":"alert|watchlist|silence","priority":"ALTA|MEDIA|BASSA","confidence":0-100,"rationale":"..."}.',
  ].join(" ");
}

export function buildDecisionUserPrompt(input: DecisionPromptInput): string {
  return JSON.stringify(input, null, 2);
}
