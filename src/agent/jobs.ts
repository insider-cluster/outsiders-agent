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
import type { AgentLoop, EvaluationBatch, RunSummary } from "./loop.ts";
import type { Logger } from "../logger.ts";
import { SpriteTaskHold } from "../sprite/task-hold.ts";
import { JobSlot } from "./job-slot.ts";

export type TriggerReason = "external" | "telegram" | "internal";
type EvalTriggerReason = TriggerReason | "admin";
export type JobKind = "poll" | "eval";

export const TRIGGER_REASONS: readonly TriggerReason[] = ["external", "telegram", "internal"];
const EVAL_SESSION_KEY = "last_scheduled_eval_session";
const JOB_STATUS_KEY = "agent:last_job_status";
type JobStateStore = Pick<AgentDb, "getAppState" | "setAppState">;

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
  last_run_id?: string | null;
}

interface EvalRun {
  run_id: string;
  reason: EvalTriggerReason;
  started_at: string;
  finished_at: string | null;
  evaluated: number | null;
  error: string | null;
  outcome?: EvaluationBatch;
}

type JobLoop = Pick<AgentLoop, "schedulerStatus" | "runPoll" | "evaluateRecent"> &
  Partial<Pick<AgentLoop, "evaluateBatchRecent">>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AgentJobs {
  private readonly config: AppConfig;
  private readonly loop: JobLoop;
  private readonly logger: Logger;
  private readonly slot: JobSlot;
  private readonly state?: JobStateStore;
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
  private lastRunId: string | null = null;
  private lastEvalRun: EvalRun | null = null;
  private stopping = false;
  private readonly work = new Set<Promise<unknown>>();
  private activeAbort?: AbortController;

  constructor(
    config: AppConfig,
    loop: JobLoop,
    logger: Logger,
    slot = new JobSlot(),
    state?: JobStateStore,
  ) {
    this.config = config;
    this.loop = loop;
    this.logger = logger.child("jobs");
    this.slot = slot;
    this.state = state;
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
      last_run_id: this.lastRunId,
    };
  }

  evaluationStatus() {
    return { running: this.runningJob, last_run: this.lastEvalRun };
  }

  async restore(): Promise<void> {
    try {
      const payload = await this.state?.getAppState(JOB_STATUS_KEY);
      if (!payload) return;
      const saved = JSON.parse(payload) as { version: number; snapshot?: JobSnapshot; evaluation?: EvalRun };
      if (saved.version !== 1 || !saved.snapshot) return;
      const previous = saved.snapshot;
      Object.assign(this.lastPollAtByReason, previous.last_poll_at_by_reason);
      this.lastRunId = previous.last_run_id ?? null;
      this.lastRunAt = previous.last_run_at;
      this.lastKind = previous.last_kind;
      this.lastReason = previous.last_reason;
      this.lastSummary = previous.last_summary;
      this.lastEvaluated = previous.last_evaluated;
      this.lastError = previous.running ? "job_interrupted" : previous.last_error;
      this.lastEvalRun = saved.evaluation ?? null;
      if (previous.running === "eval" && this.lastEvalRun) {
        this.lastEvalRun.error = "job_interrupted";
      }
    } catch {
      this.logger.warn("job status could not be restored");
    }
  }

  private async persistStatus(): Promise<void> {
    try {
      await this.state?.setAppState(JOB_STATUS_KEY, JSON.stringify({
        version: 1, snapshot: this.snapshot(), evaluation: this.lastEvalRun,
      }));
    } catch {
      this.logger.warn("job status could not be saved", { run_id: this.lastRunId });
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    void work.then(() => this.work.delete(work), () => this.work.delete(work));
    return work;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.activeAbort?.abort();
    while (this.work.size > 0) await Promise.allSettled(this.work);
  }

  private async start(
    kind: JobKind,
    reason: EvalTriggerReason,
    work: (signal: AbortSignal) => Promise<{ summary?: RunSummary; evaluated?: number; outcome?: EvaluationBatch }>,
    scheduled?: ScheduledEvaluation,
  ): Promise<TriggerResult> {
    if (this.stopping) return { accepted: false, reason: "shutting_down" };
    if (this.slot.kind) {
      return { accepted: false, reason: `already_running:${this.slot.kind}` };
    }
    if (this.loop.schedulerStatus().running) {
      return { accepted: false, reason: "already_running:agent_loop" };
    }

    // Reserve the shared slot before the asynchronous Sprite API call.
    const release = this.slot.acquire(kind);
    if (!release) return { accepted: false, reason: `already_running:${this.slot.kind}` };
    this.runningJob = kind;
    const clearSlot = () => {
      this.runningJob = null;
      release();
    };
    if (scheduled) {
      try {
        const last = await scheduled.db.getAppState(EVAL_SESSION_KEY);
        if (last === scheduled.session) {
          clearSlot();
          return { accepted: false, reason: "already_evaluated" };
        }
      } catch (error) {
        clearSlot();
        this.logger.error("could not read evaluation schedule state", { error: messageOf(error) });
        return { accepted: false, reason: "schedule_state_unavailable" };
      }
    }
    const taskName = kind === "eval" ? "outsiders-agent-eval" : "outsiders-agent-job";
    const hold = new SpriteTaskHold(this.logger, "5m", taskName);
    const acquired = await hold.acquire();
    if (!acquired.ok) {
      clearSlot();
      return {
        accepted: false,
        reason: "sprite_task_unavailable",
        task_available: acquired.available,
      };
    }
    if (this.stopping) {
      try {
        await hold.release();
      } finally {
        clearSlot();
      }
      return { accepted: false, reason: "shutting_down" };
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    this.lastRunId = runId;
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
    if (this.state) await this.persistStatus();

    this.track((async () => {
      try {
        const result = await work(controller.signal);
        controller.signal.throwIfAborted();
        if (result.summary) {
          this.lastSummary = result.summary;
          if (result.summary.errors.length > 0) this.lastError = "poll_partially_failed";
        }
        if (result.evaluated !== undefined) this.lastEvaluated = result.evaluated;
        if (evalRun) {
          evalRun.evaluated = result.evaluated ?? null;
          evalRun.outcome = result.outcome;
          if (result.outcome?.failed) {
            evalRun.error = "evaluation_partially_failed";
            this.lastError = evalRun.error;
          }
        }
        this.logger.info(`${kind} job finished`, {
          run_id: runId,
          reason,
          evaluated: result.evaluated,
          errors: result.summary?.errors.length ?? 0,
          evaluation: result.outcome,
        });
      } catch (error) {
        this.lastError = controller.signal.aborted ? "job_interrupted" : `${kind}_failed`;
        if (evalRun) evalRun.error = this.lastError;
        if (controller.signal.aborted) {
          this.logger.info(`${kind} job interrupted`, { run_id: runId, reason });
        } else {
          this.logger.error(`${kind} job failed`, { run_id: runId, reason, code: this.lastError, error: messageOf(error) });
        }
      } finally {
        try {
          await hold.release();
        } finally {
          const finishedAt = new Date().toISOString();
          this.lastRunAt = finishedAt;
          if (pollReason) this.lastPollAtByReason[pollReason] = finishedAt;
          if (evalRun) evalRun.finished_at = finishedAt;
          this.runningJob = null;
          try {
            if (this.state) await this.persistStatus();
          } finally {
            this.activeAbort = undefined;
            release();
          }
        }
      }
    })());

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
    return this.track(this.start("poll", reason, async (signal) => ({
      summary: await this.loop.runPoll(signal),
    })));
  }

  triggerEval(reason: EvalTriggerReason, scheduled?: ScheduledEvaluation): Promise<TriggerResult> {
    return this.track(this.start("eval", reason, async (signal) => {
      const outcome = await this.loop.evaluateBatchRecent?.(this.config.jobs.evalBatchSize, signal);
      const evaluated = outcome?.written ?? await this.loop.evaluateRecent(this.config.jobs.evalBatchSize);
      signal.throwIfAborted();
      if (scheduled && !outcome?.failed) await scheduled.db.setAppState(EVAL_SESSION_KEY, scheduled.session);
      return { evaluated, outcome };
    }, scheduled));
  }
}
