/**
 * HTTP surface: a tiny status page, JSON signal API, health check and SSE.
 *
 * Hono builds a fetch-style app; a small node:http adapter serves it without
 * pulling in another framework package. The page is read-only and exposes only
 * public SEC-derived signals, never configuration values or credentials.
 */

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { Hono } from "hono";

import type { AppConfig } from "./config.ts";
import type { AgentDb } from "./db-interface.ts";
import type { ConnectorSet } from "./connectors/base.ts";
import type { SignalBus } from "./bus.ts";
import type { AgentLoop } from "./agent/loop.ts";
import type { LlmClient } from "./agent/llm.ts";
import type { Logger } from "./logger.ts";
import type { SignalEvent } from "./rules/types.ts";
import { applyFeedback } from "./agent/weights.ts";

export const SERVICE_NAME = "outsiders-agent";
export const SERVICE_VERSION = "0.1.0";

const FALLBACK_HTML = `<!doctype html><html lang="it"><meta charset="utf-8"><title>Outsiders</title><body><h1>Outsiders</h1><p>Status page non trovata nel build. Esegui npm run build.</p></body></html>`;

const FALLBACK_FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#07110f"/><rect x="8" y="8" width="48" height="48" rx="14" fill="#f2b35d"/><circle cx="32" cy="33" r="12.5" fill="none" stroke="#07110f" stroke-width="8"/></svg>`;

function loadIndexHtml(): string {
  try {
    return readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
  } catch {
    return FALLBACK_HTML;
  }
}

function loadFavicon(): string {
  try {
    return readFileSync(new URL("../public/favicon.svg", import.meta.url), "utf8");
  } catch {
    return FALLBACK_FAVICON;
  }
}

export interface AppDeps {
  config: AppConfig;
  db: AgentDb;
  bus: SignalBus;
  connectors: ConnectorSet;
  llm: LlmClient;
  loop: AgentLoop;
  logger: Logger;
  startedAt?: number;
}

function clampLimit(raw: string | undefined): number {
  const parsed = Number(raw ?? "50");
  if (!Number.isFinite(parsed)) return 50;
  return Math.max(1, Math.min(200, Math.trunc(parsed)));
}

function sseFrame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createApp(deps: AppDeps): Hono {
  const { config, db, bus, connectors, llm, loop, logger } = deps;
  const startedAt = deps.startedAt ?? Date.now();
  const indexHtml = loadIndexHtml();
  const favicon = loadFavicon();
  const app = new Hono();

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

  app.get("/", (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(indexHtml);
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
      scheduler: loop.schedulerStatus(),
      sse_clients: bus.size,
      rules: config.rules,
      timestamp: new Date().toISOString(),
    });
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
