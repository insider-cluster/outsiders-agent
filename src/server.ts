/**
 * HTTP surface: a tiny status page, JSON signal API, health check and SSE.
 *
 * Hono builds a fetch-style app; a small node:http adapter serves it without
 * pulling in another framework package. The page is read-only and exposes only
 * public SEC-derived signals, never configuration values or credentials.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { Hono } from "hono";

import type { AppConfig } from "./config.ts";
import type { AgentDb } from "./db-interface.ts";
import type { ConnectorSet } from "./connectors/base.ts";
import type { SignalBus } from "./bus.ts";
import type { AgentLoop } from "./agent/loop.ts";
import type { AgentJobs, TriggerReason } from "./agent/jobs.ts";
import type { LlmClient } from "./agent/llm.ts";
import type { TelegramCommands, TelegramUpdate } from "./connectors/telegram-commands.ts";
import type { Logger } from "./logger.ts";
import type { CandidateStatus, SignalEvent } from "./rules/types.ts";
import { applyFeedback } from "./agent/weights.ts";
import { formatEvent } from "./connectors/telegram.ts";
import { CaptureError, CaptureJobManager } from "./admin/capture-job.ts";
import { buildDiagnostics } from "./admin/diagnostics.ts";
import { isHorizon } from "./eval/returns.ts";
import { proposeRules } from "./eval/proposals.ts";
import { clusterQualification, qualifiesSingleTrade } from "./rules/cluster.ts";
import { ACTIVE_RULESET_STATE_KEY, RULESETS, isRulesetId } from "./rules/registry.ts";

export const SERVICE_NAME = "outsiders-agent";
export const SERVICE_VERSION = "0.1.0";
const easternDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

const FALLBACK_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Outsiders</title><body><h1>Outsiders</h1><p>Status page not found in the build. Run npm run build.</p></body></html>`;

const FALLBACK_ADMIN_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Outsiders Admin</title><body><h1>Outsiders Admin</h1><p>Admin page not found in the build. Run npm run build.</p></body></html>`;

const FALLBACK_FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#0a1815"/><g stroke="#6fd3a2" stroke-width="3" stroke-linecap="round"><path d="M13.5 46 29 38"/><path d="M22.5 50.5 29 38.4"/><path d="M23.5 38.5 29 38"/></g><circle cx="13.5" cy="46" r="4.1" fill="#f2b35d"/><circle cx="22.5" cy="50.5" r="3.3" fill="#f2b35d"/><circle cx="23.5" cy="38.5" r="3" fill="#f2b35d"/><path d="M31 35.5 44.5 22" fill="none" stroke="#f2b35d" stroke-width="8.4" stroke-linecap="round"/><path d="M53.5 12.5 50.2 26.4 39 15.4Z" fill="#f2b35d"/></svg>`;

function loadIndexHtml(): string {
  try {
    return readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
  } catch {
    return FALLBACK_HTML;
  }
}

function loadAdminHtml(): string {
  try {
    return readFileSync(new URL("./web/admin.html", import.meta.url), "utf8");
  } catch {
    return FALLBACK_ADMIN_HTML;
  }
}

function loadFavicon(): string {
  try {
    return readFileSync(new URL("../public/favicon.svg", import.meta.url), "utf8");
  } catch {
    return FALLBACK_FAVICON;
  }
}

const FALLBACK_ROBOTS = "User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/admin\n";

function loadRobots(): string {
  try {
    return readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8");
  } catch {
    return FALLBACK_ROBOTS;
  }
}

function loadOgImage(): Buffer | null {
  try {
    return readFileSync(new URL("../public/og.png", import.meta.url));
  } catch {
    return null;
  }
}

/**
 * Open Graph, canonical links and the sitemap need absolute URLs, but the
 * deployment may not know its own public origin. Prefer PUBLIC_BASE_URL, then
 * the proxy headers, then the scheme the request actually arrived with.
 */
function resolveBaseUrl(config: AppConfig, headers: Headers, requestUrl?: string): string {
  if (config.jobs.publicBaseUrl) return config.jobs.publicBaseUrl;
  const host =
    headers.get("x-forwarded-host") ??
    headers.get("host") ??
    "outsiders-agent.sprites.app";
  const forwardedProto = headers.get("x-forwarded-proto");
  if (forwardedProto) {
    const proto = forwardedProto.split(",")[0]?.trim() || "https";
    return `${proto}://${host}`;
  }
  const proto = requestUrl?.startsWith("https:") ? "https" : "http";
  return `${proto}://${host}`;
}

function renderIndex(html: string, baseUrl: string): string {
  return html.replaceAll("{{BASE_URL}}", baseUrl);
}

function buildSitemap(baseUrl: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    `  <url><loc>${baseUrl}/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url>`,
    "</urlset>",
    "",
  ].join("\n");
}

export interface AppDeps {
  config: AppConfig;
  db: AgentDb;
  bus: SignalBus;
  connectors: ConnectorSet;
  llm: LlmClient;
  loop: AgentLoop;
  jobs?: AgentJobs;
  telegramCommands?: TelegramCommands;
  capture?: CaptureJobManager;
  logger: Logger;
  startedAt?: number;
}

function clampLimit(raw: string | undefined): number {
  const parsed = Number(raw ?? "50");
  if (!Number.isFinite(parsed)) return 50;
  return Math.max(1, Math.min(200, Math.trunc(parsed)));
}

function parseTriggerReason(value: unknown): TriggerReason | null {
  return value === "external" || value === "internal" ? value : null;
}

function bearerToken(header: string | undefined): string {
  if (!header) return "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

const ADMIN_REALM = 'Basic realm="Outsiders Admin", charset="UTF-8"';

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function equalSecret(provided: string, expected: string): boolean {
  return timingSafeEqual(digest(provided), digest(expected));
}

function parseBasicAuth(header: string | undefined): { user: string; password: string } | null {
  if (!header || !header.toLowerCase().startsWith("basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) return null;
    return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

function sseFrame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createApp(deps: AppDeps): Hono {
  const { config, db, bus, connectors, llm, loop, logger } = deps;
  const jobs = deps.jobs;
  const telegramCommands = deps.telegramCommands;
  const startedAt = deps.startedAt ?? Date.now();
  const indexHtml = loadIndexHtml();
  const adminHtml = loadAdminHtml();
  const favicon = loadFavicon();
  const ogImage = loadOgImage();
  const capture =
    deps.capture ?? new CaptureJobManager({ config, loop, db, logger });
  const adminEnabled = config.admin.password.length > 0;
  const app = new Hono();
  let rulesetWrites = Promise.resolve();

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
    );
  });

  // The admin surface owns mutations (historical replay), so it is protected
  // before anything else, including its HTML shell.
  app.use("/admin/*", async (c, next) => {
    if (!adminEnabled) {
      return c.text("Admin disabled: set ADMIN_PASSWORD in the .env file.", 503);
    }
    const auth = parseBasicAuth(c.req.header("authorization"));
    if (!auth || auth.user !== config.admin.user || !equalSecret(auth.password, config.admin.password)) {
      c.header("WWW-Authenticate", ADMIN_REALM);
      return c.text("Authentication required.", 401);
    }
    await next();
  });

  app.use("/api/admin/*", async (c, next) => {
    if (!adminEnabled) {
      return c.json({ error: "admin_disabled", detail: "ADMIN_PASSWORD is not set" }, 503);
    }
    const auth = parseBasicAuth(c.req.header("authorization"));
    if (!auth || auth.user !== config.admin.user || !equalSecret(auth.password, config.admin.password)) {
      c.header("WWW-Authenticate", ADMIN_REALM);
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  app.get("/", (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(renderIndex(indexHtml, resolveBaseUrl(config, c.req.raw.headers, c.req.url)));
  });

  app.get("/admin", (c) => {
    c.header("Cache-Control", "no-store");
    return c.redirect("/admin/info");
  });

  app.on("GET", ["/admin/info", "/admin/evaluations", "/admin/rules", "/admin/operations"], (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(adminHtml);
  });

  app.get("/api/admin/rules", (c) => {
    c.header("Cache-Control", "no-store");
    const { rulesetId, ...settings } = config.rules;
    return c.json({
      active: rulesetId,
      settings,
      mock_mode: config.mockMode,
      rulesets: Object.entries(RULESETS).map(([id, definition]) => ({
        id,
        ...definition,
        code: {
          cluster: `const settings = { clusterMinInsiders: ${settings.clusterMinInsiders}, minTotal: ${settings.minTotal} };\n` +
            `const confirmation = ${JSON.stringify(definition.confirmation, null, 2)};\n\n` +
            clusterQualification.toString(),
          single: `const enabled = ${settings.singleBigEnabled};\n` +
            `const isBigTrade = value >= ${settings.bigTrade};\n` +
            `const hasStakeJump = jumpPct !== null && jumpPct >= ${settings.stakeJumpPct};\n` +
            `const requireStakeJump = ${Boolean(definition.confirmation)};\n\n` +
            qualifiesSingleTrade.toString(),
        },
      })),
    });
  });

  app.put("/api/admin/rules/active", async (c) => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("x-outsiders-action") !== "activate-ruleset") {
      return c.json({ error: "invalid_action" }, 400);
    }
    const body = await c.req.json<{ ruleset_id?: unknown }>().catch(() => null);
    const id = body?.ruleset_id;
    if (typeof id !== "string" || !isRulesetId(id)) {
      return c.json({ error: "invalid_ruleset" }, 400);
    }

    // Keep the database and in-memory selection in the same order when admins
    // submit overlapping changes. Publish the selection only after it is saved.
    const write = rulesetWrites.then(async () => {
      const previous = config.rules.rulesetId;
      await db.setAppState(ACTIVE_RULESET_STATE_KEY, id);
      config.rules = { ...config.rules, rulesetId: id };
      if (previous !== id) logger.info("active ruleset changed", { previous, active: id });
    });
    rulesetWrites = write.catch(() => {});
    await write;
    return c.json({ active: id });
  });

  app.get("/favicon.svg", (c) => {
    c.header("Content-Type", "image/svg+xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(favicon);
  });

  // Serve the same SVG on the conventional .ico path too: some previews and
  // feed readers request /favicon.ico directly instead of reading the link tag.
  app.get("/favicon.ico", (c) => {
    c.header("Content-Type", "image/svg+xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(favicon);
  });

  // Social card for link previews on X, LinkedIn and Telegram. Optional: when
  // the file is missing the page still renders, it just has no preview image.
  app.get("/og.png", (c) => {
    if (!ogImage) return c.text("not_found", 404);
    c.header("Content-Type", "image/png");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(new Uint8Array(ogImage));
  });

  app.get("/robots.txt", (c) => {
    c.header("Content-Type", "text/plain; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(loadRobots());
  });

  app.get("/sitemap.xml", (c) => {
    c.header("Content-Type", "application/xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(buildSitemap(resolveBaseUrl(config, c.req.raw.headers, c.req.url)));
  });

  app.get("/healthz", async (c) => {
    const stats = await db.stats();
    return c.json({
      status: "ok",
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      mock_mode: config.mockMode,
      uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      db: stats,
      connectors: connectors.statuses(),
      llm: {
        enabled: llm.enabled,
        provider: llm.provider,
        detail: llm.statusText,
      },
      prices: loop.priceStatus?.() ?? null,
      scheduler: loop.schedulerStatus(),
      jobs: jobs?.snapshot() ?? null,
      sse_clients: bus.size,
      rules: config.rules,
      timestamp: new Date().toISOString(),
    });
  });

  app.on("POST", ["/api/poll", "/internal/poll"], async (c) => {
    if (!jobs) return c.json({ error: "jobs_not_configured" }, 503);
    if (!config.jobs.pollSecret) return c.json({ error: "poll_not_configured" }, 503);
    if (!equalSecret(bearerToken(c.req.header("authorization")), config.jobs.pollSecret)) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed = (await c.req.json()) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    const reason =
      parseTriggerReason(c.req.header("x-trigger-reason")) ??
      parseTriggerReason(body["reason"]) ??
      "external";
    const result = await jobs.triggerPoll(reason);
    return c.json(result, 202);
  });

  app.on("POST", ["/api/eval", "/internal/eval"], async (c) => {
    if (!jobs) return c.json({ error: "jobs_not_configured" }, 503);
    if (!config.jobs.pollSecret) return c.json({ error: "poll_not_configured" }, 503);
    if (!equalSecret(bearerToken(c.req.header("authorization")), config.jobs.pollSecret)) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed = (await c.req.json()) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    const reason =
      parseTriggerReason(c.req.header("x-trigger-reason")) ??
      parseTriggerReason(body["reason"]) ??
      "external";
    const session = c.req.header("x-evaluation-session");
    if (session !== undefined && session !== easternDate.format(new Date())) {
      return c.json({ error: "invalid_evaluation_session" }, 400);
    }
    const result = await jobs.triggerEval(reason, session ? { session, db } : undefined);
    if (result.reason === "already_evaluated") return c.json(result, 200);
    if (c.req.path === "/internal/eval" || result.accepted) {
      return c.json(result, 202);
    }
    return c.json(result, result.reason.startsWith("already_running:") ? 409 : 503);
  });

  app.post("/telegram/webhook", async (c) => {
    if (!telegramCommands || !config.telegram.webhookSecret) {
      return c.json({ error: "webhook_not_configured" }, 404);
    }
    if (
      !equalSecret(
        c.req.header("x-telegram-bot-api-secret-token") ?? "",
        config.telegram.webhookSecret,
      )
    ) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let update: TelegramUpdate;
    try {
      update = (await c.req.json()) as TelegramUpdate;
    } catch {
      return c.json({ error: "invalid_update" }, 400);
    }

    void telegramCommands.handleUpdate(update).catch((error: unknown) => {
      logger.error("telegram webhook handler failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return c.json({ ok: true });
  });

  app.get("/api/signals", async (c) => {
    const limit = clampLimit(c.req.query("limit"));
    const ticker = c.req.query("ticker")?.trim();
    const kind = c.req.query("kind")?.trim();
    const signals = await db.listSignals(limit, {
      ...(ticker ? { ticker } : {}),
      ...(kind ? { kind } : {}),
    });
    return c.json({
      signals,
      count: signals.length,
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/api/signals/:id", async (c) => {
    const id = c.req.param("id");
    if (!/^[a-f0-9]{32}$/.test(id)) {
      return c.json({ error: "invalid_signal_id" }, 400);
    }
    const signal = await db.getSignal(id);
    if (!signal) return c.json({ error: "signal_not_found" }, 404);
    return c.json({
      signal,
      evals: await db.evalsForEvent(id),
    });
  });

  app.get("/api/evaluations", async (c) => {
    const evals = await db.recentEvals(clampLimit(c.req.query("limit")));
    return c.json({ evals, count: evals.length });
  });

  app.get("/api/admin/evaluations", (c) => {
    c.header("Cache-Control", "no-store");
    if (!jobs) return c.json({ error: "jobs_not_configured" }, 503);
    return c.json(jobs.evaluationStatus());
  });

  app.get("/api/admin/evaluations/report", async (c) => {
    c.header("Cache-Control", "no-store");
    const horizon = Number(c.req.query("horizon") ?? "20");
    const offset = Number(c.req.query("offset") ?? "0");
    const cohort = c.req.query("cohort") || undefined;
    if (!isHorizon(horizon)) return c.json({ error: "invalid_horizon" }, 400);
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "invalid_offset" }, 400);
    if (cohort !== undefined && cohort !== "alert" && cohort !== "watchlist") {
      return c.json({ error: "invalid_cohort" }, 400);
    }
    const limit = 25;
    const [summary, evals, weights] = await Promise.all([
      db.evaluationSummary(horizon, cohort),
      db.recentEvals(limit, { horizon, offset, cohort }),
      db.weightRows(),
    ]);
    return c.json({
      horizon, offset, limit, summary, evals, weights,
      rules: config.rules, agent: config.agent, mock_mode: config.mockMode, proposals_available: llm.enabled,
    });
  });

  app.post("/api/admin/evaluations/proposals", async (c) => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("x-outsiders-action") !== "propose-rules") {
      return c.json({ error: "invalid_action" }, 400);
    }
    const horizon = Number(c.req.query("horizon"));
    const cohort = c.req.query("cohort") || undefined;
    if (!isHorizon(horizon)) return c.json({ error: "invalid_horizon" }, 400);
    if (cohort !== undefined && cohort !== "alert" && cohort !== "watchlist") {
      return c.json({ error: "invalid_cohort" }, 400);
    }
    if (!llm.enabled) return c.json({ error: "rule_proposals_unavailable" }, 503);
    const proposalStartedAt = Date.now();
    const scope = { horizon, cohort: cohort ?? "all" };
    logger.info("rule proposals requested", { ...scope, mock_mode: config.mockMode });
    const ideas = await proposeRules({ horizon, cohort }, config, db, llm);
    if (!ideas) {
      logger.warn("rule proposals failed", { ...scope, duration_ms: Date.now() - proposalStartedAt });
      return c.json({ error: "rule_proposals_failed" }, 502);
    }
    logger.info("rule proposals generated", {
      ...scope,
      ideas: ideas.length,
      titles: ideas.map((idea) => idea.title),
      mock_mode: config.mockMode,
      duration_ms: Date.now() - proposalStartedAt,
    });
    return c.json({ horizon, ideas, mock_mode: config.mockMode });
  });

  app.post("/api/admin/evaluations", async (c) => {
    // A cross-origin form cannot send this header with cached Basic credentials.
    if (c.req.header("x-outsiders-action") !== "evaluate") {
      return c.json({ error: "invalid_action" }, 400);
    }
    if (!jobs) return c.json({ error: "jobs_not_configured" }, 503);
    const result = await jobs.triggerEval("admin");
    if (result.accepted) return c.json(result, 202);
    const busy = result.reason.startsWith("already_running:");
    const detail = busy
      ? (result.reason === "already_running:eval"
          ? "An evaluation is already running."
          : "Signal processing is running. Try again after it finishes.")
      : "Could not keep the Sprite awake for the job. Try again.";
    return c.json({ ...result, detail }, busy ? 409 : 503);
  });

  app.get("/api/decisions", async (c) => {
    const limit = clampLimit(c.req.query("limit"));
    const action = c.req.query("action")?.trim();
    const stage = c.req.query("stage")?.trim();
    if (stage && !["triage", "news", "final"].includes(stage)) {
      return c.json({ error: "invalid_stage" }, 400);
    }
    const decisions = await db.listDecisions(limit, {
      ...(action ? { action } : {}),
      ...(stage ? { stage } : {}),
    });
    return c.json({
      decisions,
      count: decisions.length,
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/api/weights", async (c) => {
    const weights = await db.weightRows();
    return c.json({
      weights: weights.map((row) => ({
        code: row.code,
        value: row.value,
        samples: row.samples,
        updated_at: row.updatedAt,
      })),
      count: weights.length,
      min_samples: config.agent.feedbackMinSamples,
      learning_rate: config.agent.learningRate,
      min: config.agent.weightMin,
      max: config.agent.weightMax,
      horizon: config.agent.feedbackHorizon,
      generated_at: new Date().toISOString(),
    });
  });

  app.post("/api/feedback/apply", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await c.req.json()) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    const requested = body["horizon"];
    const horizon =
      typeof requested === "number" && Number.isInteger(requested) ? requested : config.agent.feedbackHorizon;
    if (horizon < 1 || horizon > 365) {
      return c.json({ error: "invalid_horizon" }, 400);
    }
    const result = await applyFeedback(horizon, { config, db, logger });
    return c.json({
      applied: result.applied,
      updated_codes: result.updatedCodes,
      horizon: result.horizon,
      disabled: result.disabled,
      weights: result.weights.map((row) => ({
        code: row.code,
        value: row.value,
        samples: row.samples,
        updated_at: row.updatedAt,
      })),
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/api/admin/overview", async (c) => {
    await capture.whenReady();
    const [stats, counts, lastRejections, purchases, storageBytes] = await Promise.all([
      db.stats(),
      db.adminCounts(),
      db.listDecisions(8, { stage: "triage", action: "rejected" }),
      db.recentPurchases(100),
      Promise.resolve().then(() => db.storageBytes()).catch(() => null),
    ]);
    const scheduler = loop.schedulerStatus();
    const jobSnapshot = jobs?.snapshot() ?? null;
    const connectorStatuses = connectors.statuses();
    const diagnostics = buildDiagnostics({
      config,
      stats,
      counts,
      scheduler,
      jobs: jobSnapshot,
      connectors: connectorStatuses,
      llm,
      lastRejections,
    });
    return c.json({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      mock_mode: config.mockMode,
      uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      timestamp: new Date().toISOString(),
      scheduler,
      jobs: jobSnapshot,
      stats,
      counts,
      storage_bytes: storageBytes,
      connectors: connectorStatuses,
      llm: {
        enabled: llm.enabled,
        provider: llm.provider,
        detail: llm.statusText,
      },
      thresholds: {
        rules: config.rules,
        agent: config.agent,
        capture_max_days: config.admin.captureMaxDays,
        capture_default_documents_per_day: config.admin.captureDefaultDocumentsPerDay,
        capture_max_documents_per_day: config.admin.captureMaxDocumentsPerDay,
      },
      recent_purchases: purchases,
      last_rejections: lastRejections,
      diagnostics,
      capture: capture.status(),
    });
  });

  app.get("/api/admin/purchases", async (c) => {
    const limit = clampLimit(c.req.query("limit"));
    const query = (c.req.query("q") ?? "").trim().slice(0, 120);
    const purchases = query
      ? await db.searchPurchases(query, limit)
      : await db.recentPurchases(limit);
    return c.json({
      purchases,
      count: purchases.length,
      query,
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/api/admin/messages", async (c) => {
    const limit = clampLimit(c.req.query("limit"));
    const query = (c.req.query("q") ?? "").trim().slice(0, 120);
    const signals = await db.listSignals(limit, { query });
    const deliveries = await db.deliveriesForEvents(signals.map((signal) => signal.event_id));
    const byEvent = new Map<string, typeof deliveries>();
    for (const row of deliveries) {
      const bucket = byEvent.get(row.eventId);
      if (bucket) bucket.push(row);
      else byEvent.set(row.eventId, [row]);
    }
    const messages = signals.map((signal) => {
      let text = "";
      try {
        text = formatEvent(signal);
      } catch {
        text = signal.summary;
      }
      return {
        event_id: signal.event_id,
        ticker: signal.ticker,
        issuer_name: signal.issuer_name,
        priority: signal.priority,
        status: signal.status ?? "alert",
        score: signal.score,
        generated_at: signal.generated_at,
        sec_url: signal.sec_url,
        text,
        deliveries: (byEvent.get(signal.event_id) ?? []).map((row) => ({
          channel: row.channel,
          chunk_index: row.chunkIndex,
          status: row.status,
          message_id: row.messageId,
          attempts: row.attempts,
          last_error: row.lastError,
          updated_at: row.updatedAt,
        })),
      };
    });
    return c.json({
      messages,
      count: messages.length,
      query,
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/api/admin/candidates", async (c) => {
    const limit = clampLimit(c.req.query("limit"));
    const query = (c.req.query("q") ?? "").trim().slice(0, 120);
    const raw = c.req.query("status")?.trim() || undefined;
    const allowed: readonly CandidateStatus[] = [
      "pending",
      "selected",
      "rejected",
      "alert",
      "watchlist",
      "silence",
    ];
    if (raw && !allowed.includes(raw as CandidateStatus)) {
      return c.json({ error: "invalid_status" }, 400);
    }
    const candidates = await db.listCandidates(raw as CandidateStatus | undefined, limit, query);
    const counts = await db.adminCounts();
    return c.json({
      candidates: candidates.map((candidate) => ({
        event_id: candidate.eventId,
        ticker: candidate.event.ticker,
        issuer_name: candidate.event.issuer_name,
        kind: candidate.event.kind,
        status: candidate.status,
        base_score: candidate.baseScore,
        weighted_score: candidate.weightedScore,
        reason_codes: candidate.reasonCodes,
        reasons: candidate.event.reasons,
        trade_date: candidate.tradeDate,
        filed: candidate.filed,
        created_at: candidate.createdAt,
        updated_at: candidate.updatedAt,
        sec_url: candidate.event.sec_url,
      })),
      counts: counts.candidates,
      count: candidates.length,
      query,
      generated_at: new Date().toISOString(),
    });
  });

  app.get("/api/admin/capture", async (c) => {
    await capture.whenReady();
    c.header("Cache-Control", "no-store");
    return c.json(capture.status());
  });

  app.post("/api/admin/capture/cancel", async (c) => {
    await capture.whenReady();
    return c.json(capture.cancel());
  });

  app.on("POST", ["/api/admin/capture/resume", "/api/admin/capture/retry"], async (c) => {
    try {
      const snapshot = c.req.path.endsWith("/retry") ? await capture.retryFailed() : await capture.resume();
      return c.json(snapshot, 202);
    } catch (error) {
      if (error instanceof CaptureError) {
        return c.json({ error: error.code, detail: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post("/api/admin/capture", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await c.req.json()) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    try {
      const snapshot = await capture.start(body);
      return c.json(snapshot, 202);
    } catch (error) {
      if (error instanceof CaptureError) {
        return c.json({ error: error.code, detail: error.message }, error.status);
      }
      throw error;
    }
  });

  app.get("/api/events", () => {
    let unsubscribe: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown): void => {
          if (closed) return;
          try {
            controller.enqueue(sseFrame(event, data));
          } catch {
            closed = true;
            if (unsubscribe) unsubscribe();
            if (heartbeat) clearInterval(heartbeat);
          }
        };
        send("hello", {
          service: SERVICE_NAME,
          mock_mode: config.mockMode,
          signals: await db.signalCount(),
        });
        unsubscribe = bus.subscribe((signal: SignalEvent) => send("signal", signal));
        heartbeat = setInterval(() => {
          send("heartbeat", { t: Date.now() });
        }, 15_000);
        heartbeat.unref();
      },
      cancel() {
        closed = true;
        if (unsubscribe) unsubscribe();
        if (heartbeat) clearInterval(heartbeat);
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  });

  app.notFound((c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.text("Not found", 404);
  });

  app.onError((error) => {
    logger.error("request failed", { error: error.message });
    return Response.json({ error: "internal_error" }, { status: 500 });
  });

  return app;
}

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

async function handleRequest(
  app: Hono,
  req: IncomingMessage,
  res: ServerResponse,
  logger: Logger,
): Promise<void> {
  try {
    const host = req.headers.host ?? "127.0.0.1";
    const url = `http://${host}${req.url ?? "/"}`;
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined;
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method ?? "GET",
      headers,
      ...(body ? { body, duplex: "half" } : {}),
    };
    const response = await app.fetch(new Request(url, init));

    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      try {
        res.setHeader(key, value);
      } catch {
        // Ignore headers node refuses to forward.
      }
    });

    if (req.method === "HEAD" || !response.body) {
      res.end();
      return;
    }

    const reader = response.body.getReader();
    let clientClosed = false;
    res.on("close", () => {
      clientClosed = true;
      void reader.cancel().catch(() => undefined);
    });
    try {
      while (!clientClosed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => res.once("drain", () => resolve()));
        }
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  } catch (error) {
    logger.error("http adapter error", {
      error: error instanceof Error ? error.message : String(error),
    });
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "internal_error" }));
    } else {
      res.destroy();
    }
  }
}

export async function serve(app: Hono, port: number, logger: Logger): Promise<RunningServer> {
  const server = createServer((req, res) => {
    void handleRequest(app, req, res, logger);
  });
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => resolve());
  });
  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  return {
    port: actualPort,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
