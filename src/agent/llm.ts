/**
 * Optional LLM client with two compatible transports.
 *
 * - openai: any OpenAI-compatible /chat/completions endpoint, including a
 *   Sprites connector base URL;
 * - ollama: Ollama's /api/chat endpoint, local or through the Ollama connector.
 *
 * The client is injectable and disabled in mock mode. Any error returns null so
 * the deterministic template explanation remains available.
 */

import type { AppConfig } from "../config.ts";
import type { FetchLike } from "../http.ts";
import { readJson, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";

export interface LlmRequest {
  system: string;
  user: string;
}

export interface LlmClient {
  readonly provider: AppConfig["llm"]["provider"];
  readonly enabled: boolean;
  readonly statusText: string;
  explain(request: LlmRequest): Promise<string | null>;
}

interface OpenAiResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

interface OllamaResponse {
  message?: { content?: string };
}

class DisabledLlm implements LlmClient {
  readonly provider: AppConfig["llm"]["provider"];
  readonly enabled = false;
  readonly statusText: string;

  constructor(provider: AppConfig["llm"]["provider"], reason: string) {
    this.provider = provider;
    this.statusText = reason;
  }

  async explain(): Promise<string | null> {
    return null;
  }
}

class HttpClientLlm implements LlmClient {
  readonly provider: AppConfig["llm"]["provider"];
  readonly enabled = true;
  readonly statusText: string;
  private readonly config: AppConfig["llm"];
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;

  constructor(
    config: AppConfig["llm"],
    logger: Logger,
    fetchImpl: FetchLike,
  ) {
    this.provider = config.provider;
    this.config = config;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.statusText =
      config.provider === "ollama"
        ? `ollama ${config.model}`
        : `openai-compatible ${config.model}`;
  }

  private endpoint(): string {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    return this.config.provider === "ollama" ? `${base}/api/chat` : `${base}/chat/completions`;
  }

  async explain(request: LlmRequest): Promise<string | null> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey) headers["Authorization"] = `Bearer ${this.config.apiKey}`;
    const messages = [
      { role: "system", content: request.system },
      { role: "user", content: request.user },
    ];
    const body =
      this.config.provider === "ollama"
        ? {
            model: this.config.model,
            messages,
            stream: false,
            options: { temperature: 0.2 },
          }
        : {
            model: this.config.model,
            messages,
            temperature: 0.2,
            max_tokens: 320,
            stream: false,
          };

    try {
      const response = await this.fetchImpl(this.endpoint(), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${truncate(await response.text())}`);
      }
      if (this.config.provider === "ollama") {
        const parsed = await readJson<OllamaResponse>(response);
        const content = parsed.message?.content?.trim();
        return content || null;
      }
      const parsed = await readJson<OpenAiResponse>(response);
      const content = parsed.choices?.[0]?.message?.content?.trim();
      return content || null;
    } catch (error) {
      this.logger.warn("explanation model failed, using template", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}

export function createLlm(
  config: AppConfig,
  logger: Logger,
  fetchImpl: FetchLike = fetch,
): LlmClient {
  if (config.mockMode) {
    return new DisabledLlm(config.llm.provider, "mock mode: no model calls");
  }
  if (config.llm.provider === "disabled") {
    return new DisabledLlm(config.llm.provider, "LLM_PROVIDER=disabled");
  }
  if (!config.llm.enabled || !config.llm.baseUrl) {
    return new DisabledLlm(
      config.llm.provider,
      "set LLM_BASE_URL or OLLAMA_CONNECTION_ID to enable explanations",
    );
  }
  const child = logger.child("llm");
  child.info("explanation model enabled", { provider: config.llm.provider, model: config.llm.model });
  return new HttpClientLlm(config.llm, child, fetchImpl);
}
