/**
 * Exa connector: short news enrichment for a signal.
 *
 * Uses the Sprites Exa connector when EXA_CONNECTION_ID is present. A direct
 * EXA_API_KEY is supported for local runs only; on a Sprite the key should stay
 * in the connector. Failures return an empty list so the agent keeps working.
 */

import type { Connector, ConnectorStatus } from "./base.ts";
import type { AppConfig } from "../config.ts";
import type { FetchLike } from "../http.ts";
import { readJson, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { NewsItem, SignalEvent } from "../rules/types.ts";

export interface ExaOptions {
  config: AppConfig["exa"];
  mockMode: boolean;
  logger: Logger;
  fetchImpl?: FetchLike;
}

interface ExaResult {
  title?: string;
  url?: string;
  publishedDate?: string;
  author?: string;
  text?: string;
  snippet?: string;
}

interface ExaResponse {
  results?: ExaResult[];
}

const MAX_QUERY_COUNT = 3;
const MOCK_PUBLISHED_DATE = "2026-11-20";

function mockQueryResults(query: string): NewsItem[] {
  const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  return [1, 2].map((position) => ({
    title: `${query} (fixture ${position})`,
    url: `https://news.example.invalid/${slug || "insider"}/${position}`,
    publishedDate: MOCK_PUBLISHED_DATE,
    source: "mock-exa",
    snippet: `Fixture deterministica Exa: ${query}. Nessun dato reale.`,
  }));
}

export class ExaNews implements Connector {
  readonly name = "exa";
  private readonly config: ExaOptions["config"];
  private readonly mockMode: boolean;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;

  constructor(options: ExaOptions) {
    this.config = options.config;
    this.mockMode = options.mockMode;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const status = this.status();
    if (status.status === "ready") {
      this.logger.info("news enrichment enabled");
    } else {
      this.logger.info("news enrichment disabled", { reason: status.detail });
    }
  }

  status(): ConnectorStatus {
    if (this.mockMode) return { status: "mock", detail: "mock mode: no network calls" };
    if (this.config.gatewayUrl) {
      return { status: "ready", detail: "Exa through the Sprites gateway" };
    }
    if (this.config.apiKey) {
      return { status: "ready", detail: "direct Exa API key (local runs only)" };
    }
    return { status: "disabled", detail: "EXA_CONNECTION_ID and EXA_API_KEY are not set" };
  }

  async search(event: SignalEvent): Promise<NewsItem[]> {
    if (this.status().status !== "ready") return [];
    const useGateway = Boolean(this.config.gatewayUrl);
    const url = useGateway ? `${this.config.gatewayUrl}/search` : "https://api.exa.ai/search";
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!useGateway && this.config.apiKey) headers["x-api-key"] = this.config.apiKey;
    const query = `${event.ticker} ${event.issuer_name} insider buying SEC Form 4`;

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          query,
          numResults: 3,
          type: "auto",
          contents: { text: { maxCharacters: 300 } },
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const body = await readJson<ExaResponse>(response);
      return (body.results ?? [])
        .filter((result) => result.title && result.url)
        .slice(0, 3)
        .map((result) => ({
          title: String(result.title),
          url: String(result.url),
          publishedDate: String(result.publishedDate ?? ""),
          source: "exa",
          snippet: String(result.snippet ?? result.text ?? "").slice(0, 300),
        }));
    } catch (error) {
      this.logger.warn("news enrichment failed, continuing without news", {
        ticker: event.ticker,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Run up to three model-planned queries, deduplicating by URL. Each query has
   * its own timeout and failure isolation: the method never throws, so a broken
   * search cannot block the decision pipeline.
   */
  async searchQueries(queries: readonly string[]): Promise<NewsItem[]> {
    const cleaned: string[] = [];
    const seenQueries = new Set<string>();
    for (const raw of queries) {
      const query = raw.replace(/\s+/g, " ").trim();
      const key = query.toLowerCase();
      if (!query || seenQueries.has(key)) continue;
      seenQueries.add(key);
      cleaned.push(query);
      if (cleaned.length >= MAX_QUERY_COUNT) break;
    }
    if (cleaned.length === 0) return [];

    const state = this.status();
    if (state.status === "mock") {
      return cleaned.flatMap((query) => mockQueryResults(query));
    }
    if (state.status !== "ready") {
      this.logger.debug("news search skipped", { reason: state.detail });
      return [];
    }

    const useGateway = Boolean(this.config.gatewayUrl);
    const url = useGateway ? `${this.config.gatewayUrl}/search` : "https://api.exa.ai/search";
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!useGateway && this.config.apiKey) headers["x-api-key"] = this.config.apiKey;

    const runQuery = async (query: string): Promise<NewsItem[]> => {
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            query,
            numResults: 5,
            type: "auto",
            contents: { text: { maxCharacters: 400 } },
          }),
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const body = await readJson<ExaResponse>(response);
        const items: NewsItem[] = [];
        for (const result of body.results ?? []) {
          if (!result.title || !result.url) continue;
          items.push({
            title: String(result.title),
            url: String(result.url),
            publishedDate: String(result.publishedDate ?? ""),
            source: useGateway ? "exa-gateway" : "exa",
            snippet: String(result.snippet ?? result.text ?? "").slice(0, 400),
          });
        }
        return items;
      } catch (error) {
        this.logger.warn("news query failed, continuing with other queries", {
          query: truncate(query, 80),
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    };

    const batches = await Promise.all(cleaned.map((query) => runQuery(query)));
    const collected: NewsItem[] = [];
    const usedUrls = new Set<string>();
    for (const item of batches.flat()) {
      const key = item.url.toLowerCase();
      if (usedUrls.has(key)) continue;
      usedUrls.add(key);
      collected.push(item);
      if (collected.length >= 10) break;
    }
    return collected;
  }
}
