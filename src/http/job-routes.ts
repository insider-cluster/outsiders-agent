import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AgentJobs } from "../agent/jobs.ts";
import { applyFeedback } from "../agent/weights.ts";
import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import { isHorizon } from "../eval/horizons.ts";
import type { Logger } from "../logger.ts";
import { bearerToken, equalSecret } from "./auth.ts";

const triggerReason = z.enum(["external", "internal"]);
const triggerRequest = z.object({ reason: triggerReason.optional() });
const feedbackRequest = z.object({ horizon: z.number().refine(isHorizon).optional() });
const easternDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

function authorized(context: Context, secret: string): boolean {
  return equalSecret(bearerToken(context.req.header("authorization")), secret);
}

async function reasonFor(context: Context): Promise<"external" | "internal"> {
  const header = triggerReason.safeParse(context.req.header("x-trigger-reason"));
  if (header.success) return header.data;
  const body = triggerRequest.safeParse(await context.req.json().catch(() => null));
  return body.data?.reason ?? "external";
}

export function registerJobRoutes(app: Hono, {
  config, db, jobs, logger,
}: {
  config: Pick<AppConfig, "agent" | "jobs">;
  db: AgentDb;
  jobs?: Pick<AgentJobs, "triggerPoll" | "triggerEval">;
  logger: Logger;
}): void {
  const secret = config.jobs.pollSecret;

  app.on("POST", ["/api/poll", "/internal/poll"], async (c) => {
    if (!jobs) return c.json({ error: "jobs_not_configured" }, 503);
    if (!secret) return c.json({ error: "poll_not_configured" }, 503);
    if (!authorized(c, secret)) return c.json({ error: "unauthorized" }, 401);
    const result = await jobs.triggerPoll(await reasonFor(c));
    if (c.req.path === "/internal/poll" || result.accepted) return c.json(result, 202);
    return c.json(result, result.reason.startsWith("already_running:") ? 409 : 503);
  });

  app.on("POST", ["/api/eval", "/internal/eval"], async (c) => {
    if (!jobs) return c.json({ error: "jobs_not_configured" }, 503);
    if (!secret) return c.json({ error: "poll_not_configured" }, 503);
    if (!authorized(c, secret)) return c.json({ error: "unauthorized" }, 401);
    const session = c.req.header("x-evaluation-session");
    if (session !== undefined && session !== easternDate.format(new Date())) {
      return c.json({ error: "invalid_evaluation_session" }, 400);
    }
    const result = await jobs.triggerEval(await reasonFor(c), session ? { session, db } : undefined);
    if (result.reason === "already_evaluated") return c.json(result, 200);
    if (c.req.path === "/internal/eval" || result.accepted) return c.json(result, 202);
    return c.json(result, result.reason.startsWith("already_running:") ? 409 : 503);
  });

  app.post("/api/feedback/apply", async (c) => {
    if (!secret) return c.json({ error: "feedback_not_configured" }, 503);
    if (!authorized(c, secret)) return c.json({ error: "unauthorized" }, 401);
    const raw = await c.req.text();
    let input: unknown = {};
    if (raw.trim()) {
      try {
        input = JSON.parse(raw);
      } catch {
        return c.json({ error: "invalid_body" }, 400);
      }
    }
    const parsed = feedbackRequest.safeParse(input);
    if (!parsed.success) return c.json({ error: "invalid_horizon" }, 400);
    const horizon = parsed.data.horizon ?? config.agent.feedbackHorizon;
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
}
