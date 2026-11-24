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
}

interface ExaResponse {
  results?: ExaResult[];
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
        throw new Error(`HTTP ${response.status}: ${truncate(await response.text())}`);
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
        }));
    } catch (error) {
      this.logger.warn("news enrichment failed, continuing without news", {
        ticker: event.ticker,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }
}
