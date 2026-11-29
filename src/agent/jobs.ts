/**
 * Asynchronous poll/eval coordinator.
 *
 * The HTTP trigger gets a 202 immediately. The job itself runs in the
 * background, protected by a Sprite Task hold so the VM does not pause in the
 * middle of EDGAR/LLM work. Only one job runs at a time on this process.
 */

import { randomUUID } from "node:crypto";

import type { AppConfig } from "../config.ts";
import type { AgentLoop, RunSummary } from "./loop.ts";
import type { Logger } from "../logger.ts";
import { SpriteTaskHold } from "../sprite/task-hold.ts";

export type TriggerReason = "external" | "telegram" | "internal";
export type JobKind = "poll" | "eval";

export const TRIGGER_REASONS: readonly TriggerReason[] = ["external", "telegram", "internal"];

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
  last_reason: TriggerReason | null;
  /**
   * Last completed poll per trigger source. `external` is the cron/Fly
   * trigger, `telegram` is /check_now, `internal` is the in-process scheduler.
   */
  last_poll_at_by_reason: Record<TriggerReason, string | null>;
  last_summary: RunSummary | null;
  last_evaluated: number | null;
  last_error: string | null;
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
  private lastReason: TriggerReason | null = null;
  private readonly lastPollAtByReason: Record<TriggerReason, string | null> = {
    external: null,
    telegram: null,
    internal: null,
  };
  private lastSummary: RunSummary | null = null;
  private lastEvaluated: number | null = null;
  private lastError: string | null = null;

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

  private async start(
    kind: JobKind,
    reason: TriggerReason,
    work: () => Promise<{ summary?: RunSummary; evaluated?: number }>,
  ): Promise<TriggerResult> {
    if (this.runningJob) {
      return { accepted: false, reason: `already_running:${this.runningJob}` };
    }

    const hold = new SpriteTaskHold(this.logger, "5m", "outsiders-agent-job");
    const acquired = await hold.acquire();
    if (!acquired.ok) {
      return {
        accepted: false,
        reason: "sprite_task_unavailable",
        task_available: acquired.available,
      };
    }

    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    this.runningJob = kind;
    this.lastRunAt = startedAt;
    this.lastKind = kind;
    this.lastReason = reason;
    if (kind === "poll") this.lastPollAtByReason[reason] = startedAt;
    this.lastError = null;

    void (async () => {
      try {
        const result = await work();
        if (result.summary) this.lastSummary = result.summary;
        if (result.evaluated !== undefined) this.lastEvaluated = result.evaluated;
        this.logger.info(`${kind} job finished`, {
          run_id: runId,
          reason,
          evaluated: result.evaluated,
          errors: result.summary?.errors.length ?? 0,
        });
      } catch (error) {
        this.lastError = messageOf(error);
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
        if (kind === "poll") this.lastPollAtByReason[reason] = finishedAt;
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

  triggerEval(reason: TriggerReason): Promise<TriggerResult> {
    return this.start("eval", reason, async () => ({
      evaluated: await this.loop.evaluateRecent(this.config.jobs.evalBatchSize),
    }));
  }
}
