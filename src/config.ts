/**
 * Environment loading and validation.
 *
 * MOCK_MODE defaults to true so the repository runs end to end without
 * credentials. Outside mock mode the SEC User-Agent is mandatory because EDGAR
 * rejects anonymous or generic clients. Every failure is reported as an
 * actionable list before the process starts listening.
 */

import { z } from "zod";

import { HORIZONS, isHorizon, type Horizon } from "./eval/horizons.ts";
import { DEFAULT_RULESET, RULESETS, getRulesConfig, isRulesetId, type RulesetId } from "./rules/registry.ts";

export type LlmProvider = "openai" | "ollama" | "disabled";

/**
 * Effort sent to OpenAI-compatible reasoning models. `none` disables the
 * reasoning trace entirely, which keeps the token budget for the JSON output.
 */
export type LlmReasoningEffort = "minimal" | "low" | "medium" | "high" | "none";

export type RulesConfig = Readonly<ReturnType<typeof getRulesConfig>>;

export interface TelegramConfig {
  botToken: string;
  chatId: string;
  gatewayUrl: string;
  allowedChatIds?: string[];
  webhookSecret: string;
  webhookUrl: string;
}

export interface AgentJobConfig {
  schedulerEnabled: boolean;
  evalOnPoll: boolean;
  pollSecret: string;
  publicBaseUrl: string;
  edgarMaxDocumentsPerPoll: number;
  edgarMaxPages: number;
  evalBatchSize: number;
}

export interface LlmConfig {
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  sessionId: string;
  reasoningEffort: LlmReasoningEffort;
  enabled: boolean;
}

export interface ConnectorConfig {
  connectionId: string;
  gatewayUrl: string;
}

export interface AdminConfig {
  /** Empty password means the admin surface is disabled. */
  user: string;
  password: string;
  captureMaxDays: number;
  /** Pre-filled value in the capture form. */
  captureDefaultDocumentsPerDay: number;
  /** Validation cap for a single capture day. */
  captureMaxDocumentsPerDay: number;
}

export interface AgentConfig {
  enabled: boolean;
  triageTopK: number;
  triageMaxCandidates: number;
  minScore: number;
  alertMinConfidence: number;
  watchlistMinConfidence: number;
  feedbackEnabled: boolean;
  feedbackHorizon: Horizon;
  feedbackMinSamples: number;
  learningRate: number;
  weightMin: number;
  weightMax: number;
}

export interface AppConfig {
  mockMode: boolean;
  port: number;
  databaseUrl: string;
  logLevel: "debug" | "info" | "warn" | "error";
  secUserAgent: string;
  edgarMaxRps: number;
  /** Parallel Form 4 fetches, still bounded by edgarMaxRps globally. */
  edgarConcurrency: number;
  edgarDownloadConcurrency: number;
  pollIntervalSeconds: number;
  readonly rules: RulesConfig;
  agent: AgentConfig;
  admin: AdminConfig;
  jobs: AgentJobConfig;
  telegram: TelegramConfig;
  llm: LlmConfig;
  pinecone: ConnectorConfig & { indexName: string; apiKey: string; host: string };
  exa: ConnectorConfig & { apiKey: string };
  priceApiUrl: string;
  prices: PriceConfig;
}

export interface PriceConfig {
  enabled: boolean;
  timeoutMs: number;
  cacheTtlSeconds: number;
  lookbackDays: number;
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(
      [
        "Invalid environment configuration:",
        ...issues.map((issue) => `  - ${issue}`),
        "",
        "Hint: copy .env.example to .env, fill the values, then retry.",
        "For the credential-free demo keep MOCK_MODE=true.",
      ].join("\n"),
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

function envBoolean(fallback: boolean) {
  return z.preprocess((value) => {
    if (value === undefined || value === "") return fallback;
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
    return value;
  }, z.boolean({ error: "Use true/false, yes/no, on/off, or 1/0" }));
}

const schema = z
  .object({
    MOCK_MODE: envBoolean(true),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z.union([z.literal(""), z.url({ protocol: /^(postgres|postgresql)$/ })]).default(""),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

    SEC_USER_AGENT: z.string().default(""),
    EDGAR_MAX_RPS: z.coerce.number().int().min(1).max(10).default(8),
    EDGAR_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(4),
    EDGAR_DOWNLOAD_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(6),
    POLL_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(86_400).default(120),

    ACTIVE_RULESET: z.custom<RulesetId>(
      (value) => typeof value === "string" && isRulesetId(value),
      { message: `Choose one of: ${Object.keys(RULESETS).join(", ")}` },
    ).default(DEFAULT_RULESET),

    AGENT_ENABLED: envBoolean(true),
    AGENT_TRIAGE_TOP_K: z.coerce.number().int().min(1).max(50).default(5),
    AGENT_TRIAGE_MAX_CANDIDATES: z.coerce.number().int().min(1).max(100).default(20),
    AGENT_MIN_SCORE: z.coerce.number().int().min(0).max(100).default(45),
    AGENT_ALERT_MIN_CONFIDENCE: z.coerce.number().int().min(0).max(100).default(65),
    AGENT_WATCHLIST_MIN_CONFIDENCE: z.coerce.number().int().min(0).max(100).default(40),
    AGENT_FEEDBACK_ENABLED: envBoolean(true),
    AGENT_FEEDBACK_HORIZON: z.preprocess(
      (value) => typeof value === "string" ? Number(value) : value,
      z.custom<Horizon>(
        (value) => typeof value === "number" && isHorizon(value),
        { message: `Choose one of: ${HORIZONS.join(", ")}` },
      ),
    ).default(20),
    AGENT_FEEDBACK_MIN_SAMPLES: z.preprocess(
      (value) => (value === "" || value === undefined ? undefined : value),
      z.coerce.number().int().min(0).max(1000).optional(),
    ),
    AGENT_LEARNING_RATE: z.coerce.number().min(0).max(1).default(0.05),
    AGENT_WEIGHT_MIN: z.coerce.number().min(0.01).max(10).default(0.5),
    AGENT_WEIGHT_MAX: z.coerce.number().min(0.01).max(10).default(2),

    SCHEDULER_ENABLED: envBoolean(true),
    EVAL_ON_POLL: envBoolean(true),
    POLL_SECRET: z.string().default(""),
    PUBLIC_BASE_URL: z.string().default(""),
    EDGAR_MAX_DOCUMENTS_PER_POLL: z.coerce.number().int().min(1).max(1000).default(100),
    EDGAR_MAX_PAGES: z.coerce.number().int().min(1).max(100).default(10),
    EVAL_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),

    ADMIN_USER: z.string().default("admin"),
    ADMIN_PASSWORD: z.string().default(""),
    ADMIN_CAPTURE_MAX_DAYS: z.coerce.number().int().min(1).max(366).default(92),
    ADMIN_CAPTURE_DEFAULT_DOCUMENTS_PER_DAY: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .default(200),
    ADMIN_CAPTURE_MAX_DOCUMENTS_PER_DAY: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .default(10_000),

    SPRITES_GATEWAY_URL: z.string().url().default("https://api.sprites.dev/v1/gateway"),
    PINECONE_CONNECTION_ID: z.string().default(""),
    PINECONE_INDEX: z.string().default(""),
    PINECONE_API_KEY: z.string().default(""),
    PINECONE_HOST: z.string().default(""),
    EXA_CONNECTION_ID: z.string().default(""),
    EXA_API_KEY: z.string().default(""),
    OLLAMA_CONNECTION_ID: z.string().default(""),
    LLM_PROVIDER: z.enum(["openai", "ollama", "disabled"]).default("openai"),
    LLM_BASE_URL: z.string().default(""),
    LLM_API_KEY: z.string().default(""),
    LLM_MODEL: z.string().default("gpt-4.1-mini"),
    LLM_SESSION_ID: z.string().default("outsiders-agent"),
    LLM_REASONING_EFFORT: z.preprocess(
      (value) => {
        if (typeof value !== "string") return value;
        const normalized = value.trim().toLowerCase();
        if (normalized === "off") return "none";
        return normalized.length > 0 ? normalized : undefined;
      },
      z.enum(["minimal", "low", "medium", "high", "none"]).default("minimal"),
    ),

    TELEGRAM_GATEWAY_URL: z.string().default(""),
    TELEGRAM_BOT_TOKEN: z.string().default(""),
    TELEGRAM_CHAT_ID: z.string().default(""),
    TELEGRAM_ALLOWED_CHAT_IDS: z.string().default(""),
    TELEGRAM_WEBHOOK_SECRET: z.string().default(""),
    TELEGRAM_WEBHOOK_URL: z.string().default(""),

    PRICE_API_URL: z.string().url().default("https://query1.finance.yahoo.com/v8/finance/chart"),
    PRICE_ENRICH_ENABLED: envBoolean(true),
    PRICE_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(8_000),
    PRICE_CACHE_TTL_SECONDS: z.coerce.number().int().min(10).max(86_400).default(900),
    PRICE_LOOKBACK_DAYS: z.coerce.number().int().min(10).max(366).default(45),
  })
  .superRefine((env, ctx) => {
    const issue = (field: keyof typeof env, message: string) =>
      ctx.addIssue({ code: "custom", path: [field], message });
    if (env.AGENT_TRIAGE_TOP_K > env.AGENT_TRIAGE_MAX_CANDIDATES) {
      issue("AGENT_TRIAGE_TOP_K", "Cannot exceed AGENT_TRIAGE_MAX_CANDIDATES.");
    }
    if (env.AGENT_WATCHLIST_MIN_CONFIDENCE > env.AGENT_ALERT_MIN_CONFIDENCE) {
      issue("AGENT_WATCHLIST_MIN_CONFIDENCE", "Cannot exceed AGENT_ALERT_MIN_CONFIDENCE.");
    }
    if (env.AGENT_WEIGHT_MIN > 1 || env.AGENT_WEIGHT_MAX < 1) {
      issue("AGENT_WEIGHT_MIN", "The weight range must include the initial weight (1).");
    }
    if (env.ADMIN_CAPTURE_DEFAULT_DOCUMENTS_PER_DAY > env.ADMIN_CAPTURE_MAX_DOCUMENTS_PER_DAY) {
      issue("ADMIN_CAPTURE_DEFAULT_DOCUMENTS_PER_DAY", "Cannot exceed ADMIN_CAPTURE_MAX_DOCUMENTS_PER_DAY.");
    }
    if (!env.MOCK_MODE && !env.SEC_USER_AGENT.includes("@")) {
      ctx.addIssue({
        code: "custom",
        path: ["SEC_USER_AGENT"],
        message:
          'SEC_USER_AGENT is required when MOCK_MODE=false. Use a real name and email, for example "Outsiders Agent alberto@example.com".',
      });
    }
    if (env.ADMIN_PASSWORD.length > 0) {
      if (env.ADMIN_PASSWORD.length < 8) {
        ctx.addIssue({
          code: "custom",
          path: ["ADMIN_PASSWORD"],
          message: "ADMIN_PASSWORD must be at least 8 characters. Leave it empty to disable /admin.",
        });
      }
      if (env.ADMIN_USER.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["ADMIN_USER"],
          message: "ADMIN_USER cannot be empty when ADMIN_PASSWORD is set.",
        });
      }
    }
  });

type Parsed = z.infer<typeof schema>;

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function gatewayFor(base: string, provider: string, connectionId: string): string {
  if (!connectionId) return "";
  return `${trimSlash(base)}/${provider}/${encodeURIComponent(connectionId)}`;
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "environment";
    return `${path}: ${issue.message}`;
  });
}

function buildConfig(env: Parsed): AppConfig {
  const gateway = trimSlash(env.SPRITES_GATEWAY_URL);
  const llmBaseUrl = env.LLM_BASE_URL
    ? trimSlash(env.LLM_BASE_URL)
    : env.OLLAMA_CONNECTION_ID
      ? gatewayFor(gateway, "ollama", env.OLLAMA_CONNECTION_ID)
      : "";

  return {
    mockMode: env.MOCK_MODE,
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    logLevel: env.LOG_LEVEL,
    secUserAgent: env.SEC_USER_AGENT,
    edgarMaxRps: env.EDGAR_MAX_RPS,
    edgarConcurrency: env.EDGAR_CONCURRENCY,
    edgarDownloadConcurrency: env.EDGAR_DOWNLOAD_CONCURRENCY,
    pollIntervalSeconds: env.POLL_INTERVAL_SECONDS,
    rules: getRulesConfig(env.ACTIVE_RULESET),
    agent: {
      enabled: env.AGENT_ENABLED,
      triageTopK: env.AGENT_TRIAGE_TOP_K,
      triageMaxCandidates: env.AGENT_TRIAGE_MAX_CANDIDATES,
      minScore: env.AGENT_MIN_SCORE,
      alertMinConfidence: env.AGENT_ALERT_MIN_CONFIDENCE,
      watchlistMinConfidence: env.AGENT_WATCHLIST_MIN_CONFIDENCE,
      feedbackEnabled: env.AGENT_FEEDBACK_ENABLED,
      feedbackHorizon: env.AGENT_FEEDBACK_HORIZON,
      feedbackMinSamples:
        env.AGENT_FEEDBACK_MIN_SAMPLES ?? (env.MOCK_MODE ? 1 : 5),
      learningRate: env.AGENT_LEARNING_RATE,
      weightMin: env.AGENT_WEIGHT_MIN,
      weightMax: env.AGENT_WEIGHT_MAX,
    },
    admin: {
      user: env.ADMIN_USER.trim() || "admin",
      password: env.ADMIN_PASSWORD,
      captureMaxDays: env.ADMIN_CAPTURE_MAX_DAYS,
      captureDefaultDocumentsPerDay: env.ADMIN_CAPTURE_DEFAULT_DOCUMENTS_PER_DAY,
      captureMaxDocumentsPerDay: env.ADMIN_CAPTURE_MAX_DOCUMENTS_PER_DAY,
    },
    jobs: {
      schedulerEnabled: env.SCHEDULER_ENABLED,
      evalOnPoll: env.MOCK_MODE && env.EVAL_ON_POLL,
      pollSecret: env.POLL_SECRET,
      publicBaseUrl: trimSlash(env.PUBLIC_BASE_URL),
      edgarMaxDocumentsPerPoll: env.EDGAR_MAX_DOCUMENTS_PER_POLL,
      edgarMaxPages: env.EDGAR_MAX_PAGES,
      evalBatchSize: env.EVAL_BATCH_SIZE,
    },
    telegram: {
      botToken: env.TELEGRAM_BOT_TOKEN,
      chatId: env.TELEGRAM_CHAT_ID,
      gatewayUrl: trimSlash(env.TELEGRAM_GATEWAY_URL),
      allowedChatIds: env.TELEGRAM_ALLOWED_CHAT_IDS.split(",")
        .map((value) => value.trim())
        .filter(Boolean),
      webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
      webhookUrl: trimSlash(env.TELEGRAM_WEBHOOK_URL),
    },
    llm: {
      provider: env.LLM_PROVIDER,
      baseUrl: llmBaseUrl,
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL,
      sessionId: env.LLM_SESSION_ID,
      reasoningEffort: env.LLM_REASONING_EFFORT,
      enabled:
        !env.MOCK_MODE && env.LLM_PROVIDER !== "disabled" && llmBaseUrl.length > 0,
    },
    pinecone: {
      connectionId: env.PINECONE_CONNECTION_ID,
      gatewayUrl: gatewayFor(gateway, "pinecone", env.PINECONE_CONNECTION_ID),
      indexName: env.PINECONE_INDEX,
      apiKey: env.PINECONE_API_KEY,
      host: env.PINECONE_HOST,
    },
    exa: {
      connectionId: env.EXA_CONNECTION_ID,
      gatewayUrl: gatewayFor(gateway, "exa", env.EXA_CONNECTION_ID),
      apiKey: env.EXA_API_KEY,
    },
    priceApiUrl: trimSlash(env.PRICE_API_URL),
    prices: {
      enabled: env.PRICE_ENRICH_ENABLED,
      timeoutMs: env.PRICE_TIMEOUT_MS,
      cacheTtlSeconds: env.PRICE_CACHE_TTL_SECONDS,
      lookbackDays: env.PRICE_LOOKBACK_DAYS,
    },
  };
}

/**
 * Parse and validate configuration. Pass an explicit environment in tests;
 * production uses process.env.
 */
export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(environment);
  if (!parsed.success) {
    throw new ConfigError(formatIssues(parsed.error));
  }
  return buildConfig(parsed.data);
}
