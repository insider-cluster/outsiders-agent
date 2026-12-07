import type { NewsItem, SignalEvent, SimilarSignal } from "../rules/types.ts";

export interface NewsSearch {
  search(event: SignalEvent): Promise<NewsItem[]>;
  searchQueries(queries: readonly string[]): Promise<NewsItem[]>;
}

export interface SimilarityMemory {
  findSimilar(event: SignalEvent): Promise<SimilarSignal[]>;
  remember(event: SignalEvent): Promise<void>;
}

export interface DeliveryResult {
  ok: boolean;
  status: "sent" | "mock" | "skipped" | "failed";
  chunks: number;
  sent: number;
  messageIds: string[];
  error?: string;
}

export interface AlertTransport {
  deliver(event: SignalEvent, chunks?: readonly string[]): Promise<DeliveryResult>;
}
