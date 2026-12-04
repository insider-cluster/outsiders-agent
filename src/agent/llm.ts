/**
 * Optional LLM client with two compatible transports.
 *
 * - openai: any OpenAI-compatible /chat/completions endpoint, including a
 *   Sprites connector base URL;
 * - ollama: Ollama's /api/chat endpoint, local or through the Ollama connector.
 * - mock: deterministic JSON fixtures, used when MOCK_MODE=true.
 *
 * `explain()` returns free text for the Telegram explanation. `completeJson()`
 * is the agent decision path: it extracts JSON (also from a fenced block),
 * validates it with a Zod schema and retries exactly once when parsing or
 * validation fails. Every failure returns null so the caller can use its
 * deterministic fallback.
 */

import type { ZodType } from "zod";

import type { AppConfig } from "../config.ts";
import type { FetchLike } from "../http.ts";
import { readJson, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";

export interface LlmRequest {
  system: string;
  user: string;
}

export interface JsonOptions {
  timeoutMs?: number;
  maxTokens?: number;
}

export interface JsonCompletion<T> {
  value: T | null;
  raw: string | null;
  repaired: boolean;
  error: string | null;
}

export interface LlmClient {
  readonly provider: AppConfig["llm"]["provider"];
  readonly enabled: boolean;
  readonly statusText: string;
  explain(request: LlmRequest): Promise<string | null>;
  completeJson<T>(
    request: LlmRequest,
    schema: ZodType<T>,
    options?: JsonOptions,
  ): Promise<JsonCompletion<T>>;
}

interface OpenAiResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

interface OllamaResponse {
  message?: { content?: string };
}

const DEFAULT_JSON_TIMEOUT_MS = 20_000;
const DEFAULT_JSON_MAX_TOKENS = 1_200;

/** Extract JSON from plain text or from a ```json fenced block. */
export function parseJsonCandidate(text: string | null): unknown {
  if (!text) return null;
  let value = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(value);
  if (fenced?.[1]) value = fenced[1].trim();
  try {
    return JSON.parse(value) as unknown;
  } catch {
    // Fall through to the brace slice below.
  }
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(value.slice(start, end + 1)) as unknown;
    } catch {
      return null;
    }
  }
  return null;
}

function emptyCompletion<T>(error: string): JsonCompletion<T> {
  return { value: null, raw: null, repaired: false, error };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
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

  async completeJson<T>(): Promise<JsonCompletion<T>> {
    return emptyCompletion<T>("llm_disabled");
  }
}

/**
 * Deterministic fixture client for MOCK_MODE. It recognises the task tag in
 * the system prompt and builds a valid response from the user payload, so the
 * whole decision pipeline runs offline.
 */
class MockLlm implements LlmClient {
  readonly provider: AppConfig["llm"]["provider"];
  readonly enabled = true;
  readonly statusText = "mock mode: deterministic fixtures";

  constructor(provider: AppConfig["llm"]["provider"]) {
    this.provider = provider;
  }

  async explain(): Promise<string | null> {
    return (
      "The signal comes from purchases reported to the SEC: this is public data, " +
      "it does not include intent and must be verified against the original filing."
    );
  }

  async completeJson<T>(
    request: LlmRequest,
    schema: ZodType<T>,
    _options?: JsonOptions,
  ): Promise<JsonCompletion<T>> {
    const payload = asRecord(parseJsonCandidate(request.user));
    let output: unknown = null;
    if (request.system.includes("[TASK:TRIAGE]") && payload) {
      const candidates = asArray(payload["candidates"])
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null)
        .sort(
          (a, b) =>
            numberField(b, "weighted_score") - numberField(a, "weighted_score") ||
            stringField(a, "candidate_id").localeCompare(stringField(b, "candidate_id")),
        );
      const selected = candidates.slice(0, Math.min(4, candidates.length));
      const selectedIds = new Set(selected.map((item) => stringField(item, "candidate_id")));
      output = {
        selected: selected.map((item) => ({
          candidate_id: stringField(item, "candidate_id"),
          expected_value: Math.max(
            0,
            Math.min(100, numberField(item, "weighted_score")),
          ),
          reason: "mock: best candidate by weighted score",
        })),
        rejected: candidates
          .filter((item) => !selectedIds.has(stringField(item, "candidate_id")))
          .map((item) => ({
            candidate_id: stringField(item, "candidate_id"),
            reason: "mock: above the selection cap",
          })),
      };
    } else if (request.system.includes("[TASK:QUERIES]") && payload) {
      const ticker = stringField(payload, "ticker");
      const issuer = stringField(payload, "issuer_name") || ticker;
      const queries = [
        `${ticker} insider buying SEC Form 4`,
        `${issuer} insider buying`,
        `${ticker} insider transaction news`,
      ]
        .map((query) => query.trim().slice(0, 120))
        .filter((query) => query.length > 0);
      output = { queries: [...new Set(queries)].slice(0, 3) };
    } else if (request.system.includes("[TASK:NEWS]") && payload) {
      const results = asArray(payload["results"])
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null);
      const relevant = results.slice(0, 3).map((item, position) => ({
        index: numberField(item, "index"),
        relevance: Math.max(60, 92 - position * 8),
        reason: "mock: title matches the ticker or issuer",
      }));
      const relevantIndexes = new Set(relevant.map((item) => item.index));
      output = {
        relevant,
        dropped: results
          .map((item) => numberField(item, "index"))
          .filter((index) => !relevantIndexes.has(index))
          .map((index) => ({ index, reason: "mock: no keyword match" })),
      };
    } else if (request.system.includes("[TASK:RULE_PROPOSALS]") && payload) {
      output = { ideas: [{
        title: "Test a stricter buying cluster",
        rule: "Compare requiring seven distinct buyers in a cluster with the active insider minimum.",
        rationale: "A stricter threshold may reduce noise but will also reduce coverage. Mock returns cannot show whether either effect holds in live data.",
        validation: "Replay the same filings under both rules, then compare excess returns and the number of signals in an untouched date range.",
      }] };
    } else if (request.system.includes("[TASK:DECISION]") && payload) {
      const weighted = numberField(payload, "weighted_score");
      const base = numberField(payload, "base_score");
      const action = weighted >= 70 ? "alert" : weighted >= 45 ? "watchlist" : "silence";
      const priority = weighted >= 70 ? "HIGH" : weighted >= 45 ? "MEDIUM" : "LOW";
      const confidence = action === "alert" ? 80 : action === "watchlist" ? 60 : 30;
      output = {
        action,
        priority,
        confidence,
        rationale:
          `mock: base score ${base}, weighted ${weighted}. ` +
          "The judgement uses only the supplied data and must be verified against the SEC filing.",
      };
    }

    const parsed = schema.safeParse(output);
    if (!parsed.success) {
      return {
        value: null,
        raw: output === null ? null : JSON.stringify(output),
        repaired: false,
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      };
    }
    return {
      value: parsed.data,
      raw: JSON.stringify(output),
      repaired: false,
      error: null,
    };
  }
}

class HttpClientLlm implements LlmClient {
  readonly provider: AppConfig["llm"]["provider"];
  readonly enabled = true;
  readonly statusText: string;
  private readonly config: AppConfig["llm"];
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;

  constructor(config: AppConfig["llm"], logger: Logger, fetchImpl: FetchLike) {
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

  private async chat(
    request: LlmRequest,
    maxTokens: number,
    timeoutMs: number,
  ): Promise<string | null> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey) headers["Authorization"] = `Bearer ${this.config.apiKey}`;
    if (this.config.baseUrl.includes("opencode.ai") && this.config.sessionId) {
      headers["x-opencode-session"] = this.config.sessionId;
    }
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
            max_tokens: maxTokens,
            // Reasoning models can spend the whole token budget before writing
            // the JSON answer. `none` or `minimal` keeps it for the content.
            reasoning_effort: this.config.reasoningEffort,
            stream: false,
          };

    try {
      const response = await this.fetchImpl(this.endpoint(), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${truncate(await response.text())}`);
      }
      if (this.config.provider === "ollama") {
        const parsed = await readJson<OllamaResponse>(response);
        return parsed.message?.content?.trim() || null;
      }
      const parsed = await readJson<OpenAiResponse>(response);
      return parsed.choices?.[0]?.message?.content?.trim() || null;
    } catch (error) {
      this.logger.warn("model call failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async explain(request: LlmRequest): Promise<string | null> {
    return this.chat(request, 320, 25_000);
  }

  async completeJson<T>(
    request: LlmRequest,
    schema: ZodType<T>,
    options: JsonOptions = {},
  ): Promise<JsonCompletion<T>> {
    const startedAt = Date.now();
    const timeoutMs = options.timeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;
    const maxTokens = options.maxTokens ?? DEFAULT_JSON_MAX_TOKENS;
    const first = await this.chat(request, maxTokens, timeoutMs);
    const firstParsed = parseJsonCandidate(first);
    if (firstParsed !== null) {
      const validation = schema.safeParse(firstParsed);
      if (validation.success) {
        this.logger.debug("model json completion", {
          duration_ms: Date.now() - startedAt,
          repaired: false,
          max_tokens: maxTokens,
          reasoning_effort: this.config.reasoningEffort,
        });
        return { value: validation.data, raw: first, repaired: false, error: null };
      }
    }
    const firstError =
      firstParsed === null ? "the response does not contain valid JSON" : "JSON does not match the schema";

    const repairRequest: LlmRequest = {
      system: request.system,
      user:
        `${request.user}\n\n` +
        `The previous response was invalid (${firstError}). ` +
        "Reply ONLY with a JSON object that matches the required schema, without prose and without markdown.",
    };
    const second = await this.chat(repairRequest, maxTokens, timeoutMs);
    const secondParsed = parseJsonCandidate(second);
    if (secondParsed !== null) {
      const validation = schema.safeParse(secondParsed);
      if (validation.success) {
        this.logger.debug("model json completion repaired", {
          duration_ms: Date.now() - startedAt,
          max_tokens: maxTokens,
          reasoning_effort: this.config.reasoningEffort,
        });
        return { value: validation.data, raw: second, repaired: true, error: null };
      }
    }
    const raw = second ?? first ?? "";
    this.logger.warn("model returned invalid JSON, using deterministic fallback", {
      first_error: firstError,
      duration_ms: Date.now() - startedAt,
      max_tokens: maxTokens,
      reasoning_effort: this.config.reasoningEffort,
      raw_preview: truncate(raw, 400),
    });
    return {
      value: null,
      raw: second ?? first,
      repaired: true,
      error: secondParsed === null ? "invalid_json" : "schema_mismatch",
    };
  }
}

export function createLlm(
  config: AppConfig,
  logger: Logger,
  fetchImpl: FetchLike = fetch,
): LlmClient {
  if (config.mockMode) {
    return new MockLlm(config.llm.provider);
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
