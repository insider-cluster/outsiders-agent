/**
 * Asynchronous poll/eval coordinator.
 *
 * The HTTP trigger gets a 202 immediately. The job itself runs in the
 * background, protected by a Sprite Task hold so the VM does not pause in the
 * middle of EDGAR/LLM work. Only one job runs at a time on this process.
 */

import { randomUUID } from "node:crypto";

import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { AgentLoop, RunSummary } from "./loop.ts";
import type { Logger } from "../logger.ts";
import { SpriteTaskHold } from "../sprite/task-hold.ts";

export type TriggerReason = "external" | "telegram" | "internal";
type EvalTriggerReason = TriggerReason | "admin";
export type JobKind = "poll" | "eval";

export const TRIGGER_REASONS: readonly TriggerReason[] = ["external", "telegram", "internal"];
const EVAL_SESSION_KEY = "last_scheduled_eval_session";

interface ScheduledEvaluation {
  session: string;
  db: Pick<AgentDb, "getAppState" | "setAppState">;
}

export interface TriggerResult {
  accepted: boolean;
  run_id?: string;
  reason: string;
  task_available?: boolean;
}

export interface JobSnapshot {
  running: JobKind | null;
  last_run_at: string | null;
  last_kind: JobKind | null;
  last_reason: EvalTriggerReason | null;
  /**
   * Last completed poll per trigger source. `external` is the cron/Fly
   * trigger, `telegram` is /check_now, `internal` is the in-process scheduler.
   */
  last_poll_at_by_reason: Record<TriggerReason, string | null>;
  last_summary: RunSummary | null;
  last_evaluated: number | null;
  last_error: string | null;
}

interface EvalRun {
  run_id: string;
  reason: EvalTriggerReason;
  started_at: string;
  finished_at: string | null;
  evaluated: number | null;
  error: string | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AgentJobs {
  private readonly config: AppConfig;
  private readonly loop: AgentLoop;
  private readonly logger: Logger;
  private runningJob: JobKind | null = null;
  private lastRunAt: string | null = null;
  private lastKind: JobKind | null = null;
  private lastReason: EvalTriggerReason | null = null;
  private readonly lastPollAtByReason: Record<TriggerReason, string | null> = {
    external: null,
    telegram: null,
    internal: null,
  };
  private lastSummary: RunSummary | null = null;
  private lastEvaluated: number | null = null;
  private lastError: string | null = null;
  private lastEvalRun: EvalRun | null = null;

  constructor(config: AppConfig, loop: AgentLoop, logger: Logger) {
    this.config = config;
    this.loop = loop;
    this.logger = logger.child("jobs");
  }

  snapshot(): JobSnapshot {
    return {
      running: this.runningJob,
      last_run_at: this.lastRunAt,
      last_kind: this.lastKind,
      last_reason: this.lastReason,
      last_poll_at_by_reason: { ...this.lastPollAtByReason },
      last_summary: this.lastSummary,
      last_evaluated: this.lastEvaluated,
      last_error: this.lastError,
    };
  }

  evaluationStatus() {
    return { running: this.runningJob, last_run: this.lastEvalRun };
  }

  private async start(
    kind: JobKind,
    reason: EvalTriggerReason,
    work: () => Promise<{ summary?: RunSummary; evaluated?: number }>,
    scheduled?: ScheduledEvaluation,
  ): Promise<TriggerResult> {
    if (this.runningJob) {
      return { accepted: false, reason: `already_running:${this.runningJob}` };
    }
    if (kind === "eval" && this.loop.schedulerStatus().running) {
      return { accepted: false, reason: "already_running:agent_loop" };
    }

    // Reserve the shared slot before the asynchronous Sprite API call.
    this.runningJob = kind;
    if (scheduled) {
      try {
        const last = await scheduled.db.getAppState(EVAL_SESSION_KEY);
        if (last === scheduled.session) {
          this.runningJob = null;
          return { accepted: false, reason: "already_evaluated" };
        }
      } catch (error) {
        this.runningJob = null;
        this.logger.error("could not read evaluation schedule state", { error: messageOf(error) });
        return { accepted: false, reason: "schedule_state_unavailable" };
      }
    }
    const taskName = kind === "eval" ? "outsiders-agent-eval" : "outsiders-agent-job";
    const hold = new SpriteTaskHold(this.logger, "5m", taskName);
    const acquired = await hold.acquire();
    if (!acquired.ok) {
      this.runningJob = null;
      return {
        accepted: false,
        reason: "sprite_task_unavailable",
        task_available: acquired.available,
      };
    }

    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    this.lastRunAt = startedAt;
    this.lastKind = kind;
    this.lastReason = reason;
    const pollReason = kind === "poll" && reason !== "admin" ? reason : null;
    if (pollReason) this.lastPollAtByReason[pollReason] = startedAt;
    this.lastError = null;
    const evalRun: EvalRun | null = kind === "eval"
      ? {
          run_id: runId,
          reason,
          started_at: startedAt,
          finished_at: null,
          evaluated: null,
          error: null,
        }
      : null;
    if (evalRun) this.lastEvalRun = evalRun;

    void (async () => {
      try {
        const result = await work();
        if (result.summary) this.lastSummary = result.summary;
        if (result.evaluated !== undefined) this.lastEvaluated = result.evaluated;
        if (evalRun) evalRun.evaluated = result.evaluated ?? null;
        this.logger.info(`${kind} job finished`, {
          run_id: runId,
          reason,
          evaluated: result.evaluated,
          errors: result.summary?.errors.length ?? 0,
        });
      } catch (error) {
        this.lastError = messageOf(error);
        if (evalRun) evalRun.error = this.lastError;
        this.logger.error(`${kind} job failed`, {
          run_id: runId,
          reason,
          error: this.lastError,
        });
      } finally {
        await hold.release();
        this.runningJob = null;
        const finishedAt = new Date().toISOString();
        this.lastRunAt = finishedAt;
        if (pollReason) this.lastPollAtByReason[pollReason] = finishedAt;
        if (evalRun) evalRun.finished_at = finishedAt;
      }
    })();

    this.logger.info(`${kind} job accepted`, {
      run_id: runId,
      reason,
      task_available: acquired.available,
    });
    return {
      accepted: true,
      run_id: runId,
      reason: "started",
      task_available: acquired.available,
    };
  }

  triggerPoll(reason: TriggerReason): Promise<TriggerResult> {
    return this.start("poll", reason, async () => ({
      summary: await this.loop.runPoll(),
    }));
  }

  triggerEval(reason: EvalTriggerReason, scheduled?: ScheduledEvaluation): Promise<TriggerResult> {
    return this.start("eval", reason, async () => {
      const evaluated = await this.loop.evaluateRecent(this.config.jobs.evalBatchSize);
      if (scheduled) await scheduled.db.setAppState(EVAL_SESSION_KEY, scheduled.session);
      return { evaluated };
    }, scheduled);
  }
}
