/**
 * Prompts for the optional explanation model.
 *
 * The model only explains a signal that the deterministic rules already
 * accepted. It must not invent numbers, give investment advice, or produce a
 * price target. Output is Italian because it is published on the channel.
 */

import type { NewsItem, SignalEvent, SimilarSignal } from "../rules/types.ts";

export interface PromptInput {
  event: SignalEvent;
  news: NewsItem[];
  similar: SimilarSignal[];
}

export function buildSystemPrompt(): string {
  return [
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
