/**
 * Pinecone connector: similar-signal memory.
 *
 * The Sprites gateway keeps the Pinecone key outside the VM. This module sends
 * a small deterministic text embedding and stores only metadata needed to show
 * "we have seen a similar signal before". Without a connection id, mock mode,
 * or a successful response it is a no-op and never blocks delivery.
 *
 * The exact data-plane path depends on the connector configuration, so verify
 * it on the connector detail page before enabling it in production. The index
 * used by this scaffold expects 64 dimensions.
 */

import type { Connector, ConnectorStatus } from "./base.ts";
import type { AppConfig } from "../config.ts";
import type { FetchLike } from "../http.ts";
import { readJson, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { SignalEvent, SimilarSignal } from "../rules/types.ts";

const DIMENSIONS = 64;
const NAMESPACE = "signals";

export interface PineconeOptions {
  config: AppConfig["pinecone"];
  mockMode: boolean;
  logger: Logger;
  fetchImpl?: FetchLike;
}

interface PineconeMatch {
  id?: string;
  score?: number;
  metadata?: Record<string, unknown>;
}

interface PineconeQueryResponse {
  matches?: PineconeMatch[];
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Deterministic hashed bag-of-words embedding, good enough for a demo memory. */
export function embedText(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  for (const token of tokens) {
    const index = fnv1a(token) % DIMENSIONS;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => Math.round((value / norm) * 1_000_000) / 1_000_000);
}

function eventText(event: SignalEvent): string {
  return [
    event.kind,
    event.ticker,
    event.issuer_name,
    event.reasons.join(" "),
    event.members.map((member) => member.role).join(" "),
  ].join(" ");
}

export class PineconeMemory implements Connector {
  readonly name = "pinecone";
  private readonly config: PineconeOptions["config"];
  private readonly mockMode: boolean;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;

  constructor(options: PineconeOptions) {
    this.config = options.config;
    this.mockMode = options.mockMode;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const status = this.status();
    if (status.status === "ready") {
      this.logger.info("similar-signal memory enabled", { detail: status.detail });
    } else {
      this.logger.info("similar-signal memory disabled", { reason: status.detail });
    }
  }

  status(): ConnectorStatus {
    if (this.mockMode) return { status: "mock", detail: "mock mode: no network calls" };
    if (this.config.apiKey && this.config.host) {
      return { status: "ready", detail: "direct Pinecone data plane (API key + index host)" };
    }
    if (!this.config.connectionId || !this.config.gatewayUrl) {
      return {
        status: "disabled",
        detail: "PINECONE_CONNECTION_ID or PINECONE_API_KEY + PINECONE_HOST not set",
      };
    }
    if (!this.config.indexName) {
      return { status: "disabled", detail: "PINECONE_INDEX not set" };
    }
    return { status: "ready", detail: `index ${this.config.indexName} through the Sprites gateway` };
  }

  private get direct(): boolean {
    return Boolean(this.config.apiKey && this.config.host);
  }

  private get baseUrl(): string {
    if (this.direct) {
      const host = this.config.host.replace(/^https?:\/\//, "").replace(/\/+$/, "");
      return `https://${host}`;
    }
    return `${this.config.gatewayUrl}/indexes/${encodeURIComponent(this.config.indexName)}`;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.direct) headers["Api-Key"] = this.config.apiKey;
    return headers;
  }

  async findSimilar(event: SignalEvent): Promise<SimilarSignal[]> {
    if (this.status().status !== "ready") return [];
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/query`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          vector: embedText(eventText(event)),
          topK: 3,
          includeMetadata: true,
          namespace: NAMESPACE,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${truncate(await response.text())}`);
      }
      const body = await readJson<PineconeQueryResponse>(response);
      return (body.matches ?? [])
        .filter((match) => match.id && match.id !== event.event_id)
        .map((match) => ({
          eventId: String(match.id),
          ticker: String(match.metadata?.["ticker"] ?? ""),
          score: Number(match.metadata?.["score"] ?? Math.round((match.score ?? 0) * 100)),
          generatedAt: String(match.metadata?.["generated_at"] ?? ""),
        }))
        .slice(0, 3);
    } catch (error) {
      this.logger.warn("similarity query failed, continuing without memory", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async remember(event: SignalEvent): Promise<void> {
    if (this.status().status !== "ready") return;
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/vectors/upsert`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          vectors: [
            {
              id: event.event_id,
              values: embedText(eventText(event)),
              metadata: {
                ticker: event.ticker,
                kind: event.kind,
                score: event.score,
                generated_at: event.generated_at,
              },
            },
          ],
          namespace: NAMESPACE,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${truncate(await response.text())}`);
      }
      this.logger.debug("signal remembered", { event_id: event.event_id });
    } catch (error) {
      this.logger.warn("memory write failed, signal still delivered", {
        event_id: event.event_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
