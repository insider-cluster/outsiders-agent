/**
 * Background controller for historical downloads and analysis.
 *
 * The admin page polls this controller for progress. Only one job can run at a time,
 * and the AgentLoop holds its scheduler lock for the entire range.
 *
 * The snapshot is persisted in `app_state` after every completed day, so a
 * service restart does not lose the days already processed: the job comes back
 * as `interrupted` and can be resumed from the next day. A Sprite Task lease is
 * held for the whole run (same mechanism as the poll job, different task id),
 * so the Sprite does not pause while the capture is working.
 */

import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { AgentLoop } from "../agent/loop.ts";
import { JobSlot } from "../agent/job-slot.ts";
import type { BackfillDay, BackfillMode, BackfillProgress, BackfillResult, RunSummary } from "../agent/loop.ts";
import { SecError } from "../edgar/client.ts";
import type { DownloadProgress } from "../edgar/download.ts";
import type { Logger } from "../logger.ts";
import { isRulesetId, type RulesetId } from "../rules/registry.ts";
import type { ActiveRuleset } from "../rules/selection.ts";
import {
  SpriteTaskHold,
  type AcquireResult,
  type TaskHoldSnapshot,
} from "../sprite/task-hold.ts";

export type CaptureState =
  | "idle"
  | "running"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled";

export interface CaptureRequest {
  /** Older snapshots without a mode resume as combined replays. */
  mode?: BackfillMode;
  downloadId?: string;
  rulesetId?: RulesetId;
  from: string;
  to: string;
  maxDocumentsPerDay: number;
  force: boolean;
  deliver: boolean;
}

export interface CaptureSnapshot {
  state: CaptureState;
  request: CaptureRequest | null;
  total_days: number;
  completed_days: number;
  current_day: string | null;
  started_at: string | null;
  finished_at: string | null;
  cancel_requested: boolean;
  error: string | null;
  last_day: BackfillDay | null;
  days: BackfillDay[];
  result: BackfillResult | null;
  /** Live Sprite Task lease used to keep the Sprite awake. */
  task: TaskHoldSnapshot;
  download_progress: DownloadProgress[];
  retry_days: string[] | null;
}

export class CaptureError extends Error {
  readonly status: 400 | 401 | 409;
  readonly code: string;

  constructor(code: string, message: string, status: 400 | 401 | 409 = 400) {
    super(message);
    this.name = "CaptureError";
    this.code = code;
    this.status = status;
  }
}

/** The subset of SpriteTaskHold used by this manager; easy to fake in tests. */
export interface CaptureTaskHold {
  acquire(): Promise<AcquireResult>;
  release(): Promise<void>;
  snapshot(): TaskHoldSnapshot;
}

export interface CaptureJobDeps {
  config: AppConfig;
  loop: Pick<AgentLoop, "schedulerStatus" | "runBackfill">;
  db: AgentDb;
  logger: Logger;
  hold?: CaptureTaskHold;
  slot?: JobSlot;
  rulesets?: Pick<ActiveRuleset, "current">;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATE_KEY = "capture:current";
const STATE_VERSION = 1;

type StoredSnapshot = Omit<CaptureSnapshot, "task" | "cancel_requested" | "download_progress">;

interface PersistedCapture {
  version: number;
  snapshot: StoredSnapshot;
}

export function validIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time)) return false;
  return new Date(time).toISOString().slice(0, 10) === value;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function dayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  return Math.floor((end - start) / 86_400_000) + 1;
}

function nextIsoDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function emptyTaskSnapshot(): TaskHoldSnapshot {
  return {
    available: false,
    active: false,
    last_refresh_at: null,
    expires_at: null,
    error: null,
  };
}

function initialSnapshot(): CaptureSnapshot {
  return {
    state: "idle",
    request: null,
    total_days: 0,
    completed_days: 0,
    current_day: null,
    started_at: null,
    finished_at: null,
    cancel_requested: false,
    error: null,
    last_day: null,
    days: [],
    result: null,
    task: emptyTaskSnapshot(),
    download_progress: [],
    retry_days: null,
  };
}

function emptyTotals(): RunSummary {
  return {
    skipped: false,
    purchases: 0,
    newCandidates: 0,
    newSignals: 0,
    duplicates: 0,
    delivered: 0,
    deliveryFailures: 0,
    evaluated: 0,
    triaged: 0,
    feedbackApplied: 0,
    errors: [],
  };
}

function totalsFromDays(days: readonly BackfillDay[]): RunSummary {
  const totals = emptyTotals();
  for (const day of days) {
    totals.purchases += day.purchases;
    totals.newCandidates += day.new_candidates;
    totals.newSignals += day.new_signals;
    totals.duplicates += day.duplicates;
    totals.delivered += day.delivered;
    if (day.error) totals.errors.push(`${day.day}: ${day.error}`);
  }
  return totals;
}

function mergeTotals(base: RunSummary, next: RunSummary): RunSummary {
  return {
    skipped: next.skipped,
    purchases: base.purchases + next.purchases,
    newCandidates: base.newCandidates + next.newCandidates,
    newSignals: base.newSignals + next.newSignals,
    duplicates: base.duplicates + next.duplicates,
    delivered: base.delivered + next.delivered,
    deliveryFailures: base.deliveryFailures + next.deliveryFailures,
    evaluated: base.evaluated + next.evaluated,
    triaged: base.triaged + next.triaged,
    feedbackApplied: base.feedbackApplied + next.feedbackApplied,
    errors: [...base.errors, ...next.errors],
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class CaptureJobManager {
  private readonly config: AppConfig;
  private readonly loop: CaptureJobDeps["loop"];
  private readonly db: AgentDb;
  private readonly logger: Logger;
  private readonly hold: CaptureTaskHold;
  private readonly slot: JobSlot;
  private readonly rulesets?: Pick<ActiveRuleset, "current">;
  private snapshot: CaptureSnapshot = initialSnapshot();
  private readonly ready: Promise<void>;
  private persistChain: Promise<void> = Promise.resolve();
  private active = false;
  private downloadAbort?: AbortController;
  private work?: Promise<void>;
  private releaseSlot?: () => void;
  private stopping = false;

  constructor(deps: CaptureJobDeps) {
    this.config = deps.config;
    this.loop = deps.loop;
    this.db = deps.db;
    this.logger = deps.logger.child("capture");
    this.slot = deps.slot ?? new JobSlot();
    this.rulesets = deps.rulesets;
    this.hold =
      deps.hold ??
      new SpriteTaskHold(this.logger, "1h", "outsiders-agent-capture");
    this.ready = this.restore();
  }

  /** Wait for the persisted state to be loaded (routes call this). */
  async whenReady(): Promise<void> {
    await this.ready;
  }

  status(): CaptureSnapshot {
    return {
      ...this.snapshot,
      task: this.hold.snapshot(),
      days: this.snapshot.days.map((day) => ({ ...day })),
      request: this.snapshot.request ? { ...this.snapshot.request } : null,
      download_progress: this.snapshot.download_progress.map((day) => ({ ...day })),
      retry_days: this.snapshot.retry_days?.slice() ?? null,
    };
  }

  cancel(): CaptureSnapshot {
    if (this.snapshot.state === "running") {
      this.snapshot.cancel_requested = true;
      this.downloadAbort?.abort();
      this.logger.info("backfill cancellation requested");
    }
    return this.status();
  }

  async start(input: unknown): Promise<CaptureSnapshot> {
    await this.ready;
    if (this.active) {
      throw new CaptureError("capture_running", "A capture is already running.", 409);
    }

    const body = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const mode = body["mode"] ?? "replay";
    if (mode !== "download" && mode !== "analysis" && mode !== "replay") {
      throw new CaptureError("invalid_mode", "Choose download or analysis.");
    }
    const from = body["from"];
    const to = body["to"];
    if (!validIsoDate(from) || !validIsoDate(to)) {
      throw new CaptureError("invalid_dates", "Use dates in YYYY-MM-DD format.");
    }
    if (from > to) {
      throw new CaptureError("invalid_range", "The start date must be before the end date.");
    }
    if (to > todayUtc()) {
      throw new CaptureError("future_date", "The end date cannot be in the future.");
    }
    const totalDays = dayCount(from, to);
    if (totalDays > this.config.admin.captureMaxDays) {
      throw new CaptureError(
        "range_too_long",
        `The range exceeds the maximum of ${this.config.admin.captureMaxDays} days.`,
      );
    }

    const rawLimit = mode === "analysis" ? undefined : body["max_documents_per_day"];
    const requestedLimit =
      typeof rawLimit === "number" ||
      (typeof rawLimit === "string" && rawLimit.trim().length > 0)
        ? Number(rawLimit)
        : this.config.admin.captureDefaultDocumentsPerDay;
    const maxDocumentsPerDay = Math.trunc(Number(requestedLimit));
    if (
      !Number.isFinite(maxDocumentsPerDay) ||
      maxDocumentsPerDay < 1 ||
      maxDocumentsPerDay > this.config.admin.captureMaxDocumentsPerDay
    ) {
      throw new CaptureError(
        "invalid_document_limit",
        `The document limit per day must be between 1 and ${this.config.admin.captureMaxDocumentsPerDay}.`,
      );
    }

    this.assertAvailable(mode);

    const request: CaptureRequest = {
      mode,
      ...(mode === "download" ? { downloadId: randomUUID() } : {}),
      ...(mode !== "download" ? { rulesetId: (this.rulesets?.current() ?? this.config.rules).rulesetId } : {}),
      from,
      to,
      maxDocumentsPerDay,
      force: mode === "replay" && body["force"] === true,
      deliver: mode !== "download" && body["deliver"] === true,
    };
    await this.acquireTask();
    const previous = this.snapshot;
    try {
      this.snapshot = {
        ...initialSnapshot(),
        state: "running",
        request,
        total_days: totalDays,
        started_at: new Date().toISOString(),
        task: this.hold.snapshot(),
      };
      await this.persist(true);
    } catch (error) {
      this.snapshot = previous;
      await this.releaseTask();
      throw error;
    }
    this.logger.info("backfill started", {
      from,
      to,
      mode,
      days: totalDays,
      max_documents_per_day: maxDocumentsPerDay,
      force: request.force,
      deliver: request.deliver,
    });
    if (this.stopping) await this.releaseTask();
    else this.launch(request, from, false);
    return this.status();
  }

  /**
   * Continue an interrupted/cancelled/failed capture. Queued downloads resume
   * at the first unfinished day; older captures retry their last failed day.
   */
  async resume(): Promise<CaptureSnapshot> {
    await this.ready;
    if (this.active) {
      throw new CaptureError("capture_running", "A capture is already running.", 409);
    }
    const request = this.snapshot.request;
    if (!request) {
      throw new CaptureError("nothing_to_resume", "No capture to resume.", 409);
    }
    if (
      this.snapshot.state !== "interrupted" &&
      this.snapshot.state !== "cancelled" &&
      this.snapshot.state !== "failed"
    ) {
      throw new CaptureError(
        "nothing_to_resume",
        "The capture is not in a resumable state.",
        409,
      );
    }
    this.assertAvailable(request.mode ?? "replay");
    if (request.rulesetId && !isRulesetId(request.rulesetId)) {
      throw new CaptureError("ruleset_unavailable", "The ruleset pinned to this job is not available.", 409);
    }

    const last = this.snapshot.days.at(-1);
    let from = request.from;
    if (this.snapshot.retry_days !== null) {
      from = this.snapshot.retry_days[0] ?? request.from;
    } else if (last) {
      from = last.error && !request.downloadId ? last.day : nextIsoDay(last.day);
    }
    if (from > request.to) {
      this.snapshot.state = "completed";
      this.snapshot.current_day = null;
      this.snapshot.cancel_requested = false;
      this.snapshot.finished_at = new Date().toISOString();
      await this.persist();
      return this.status();
    }

    const pinned = request.mode !== "download" && !request.rulesetId
      ? { ...request, rulesetId: (this.rulesets?.current() ?? this.config.rules).rulesetId }
      : request;
    return this.continue(pinned, from, this.snapshot.retry_days);
  }

  async retryFailed(): Promise<CaptureSnapshot> {
    await this.ready;
    if (this.active) {
      throw new CaptureError("capture_running", "A capture is already running.", 409);
    }
    const { request, state, days } = this.snapshot;
    const retryDays = days.filter((day) => day.document_errors > 0).map((day) => day.day);
    const first = retryDays[0];
    if (state !== "completed" || !request?.downloadId || !first) {
      throw new CaptureError("nothing_to_retry", "There are no failed filings in a completed queued download.", 409);
    }
    this.assertAvailable("download");
    return this.continue(request, first, retryDays);
  }

  private async continue(request: CaptureRequest, from: string, retryDays: string[] | null): Promise<CaptureSnapshot> {
    await this.acquireTask();
    const previous = this.snapshot;
    this.snapshot = {
      ...previous,
      state: "running",
      request,
      retry_days: retryDays,
      error: null,
      result: null,
      finished_at: null,
      cancel_requested: false,
      current_day: from,
      total_days: dayCount(request.from, request.to),
      completed_days: previous.days.length,
    };
    try {
      await this.persist(true);
    } catch (error) {
      this.snapshot = previous;
      await this.releaseTask();
      throw error;
    }
    this.logger.info("backfill resumed", {
      from,
      to: request.to,
      completed_days: this.snapshot.days.length,
    });
    if (this.stopping) await this.releaseTask();
    else this.launch(request, from, true);
    return this.status();
  }

  /** Release the lease and mark a running capture as interrupted on shutdown. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.snapshot.state === "running") {
      this.snapshot.cancel_requested = true;
      this.snapshot.state = "interrupted";
      this.snapshot.error = "Service is shutting down: resume from the console.";
      this.snapshot.current_day = null;
      this.snapshot.finished_at = new Date().toISOString();
      this.downloadAbort?.abort();
      try {
        await this.persist();
      } finally {
        await this.work;
      }
      return;
    }
    await this.work;
  }

  private assertAvailable(mode: BackfillMode): void {
    if (this.stopping) throw new CaptureError("shutting_down", "The service is shutting down.", 409);
    if (this.config.mockMode) {
      throw new CaptureError("capture_unavailable", "Historical operations require MOCK_MODE=false.", 409);
    }
    const scheduler = this.loop.schedulerStatus();
    if (mode !== "analysis" && !scheduler.edgar_configured) {
      throw new CaptureError(
        "capture_unavailable",
        "EDGAR is not configured: set SEC_USER_AGENT and restart the agent.",
        409,
      );
    }
    if (scheduler.running) {
      throw new CaptureError("agent_running", "The agent is already running. Try again when the current job ends.", 409);
    }
  }

  private async acquireTask(): Promise<void> {
    const release = this.slot.acquire("capture");
    if (!release) throw new CaptureError("agent_running", "Another job is already running.", 409);
    this.releaseSlot = release;
    this.active = true;
    try {
      const acquired = await this.hold.acquire();
      if (!acquired.ok) {
        throw new CaptureError(
          "sprite_task_unavailable",
          acquired.error
            ? `Could not acquire the Sprites task: ${acquired.error}`
            : "Could not acquire the Sprites task to prevent the pause.",
          409,
        );
      }
      if (this.stopping) throw new CaptureError("shutting_down", "The service is shutting down.", 409);
    } catch (error) {
      await this.releaseTask();
      throw error;
    }
  }

  private async releaseTask(): Promise<void> {
    try {
      await this.hold.release();
    } finally {
      this.active = false;
      this.downloadAbort = undefined;
      this.releaseSlot?.();
      this.releaseSlot = undefined;
    }
  }

  private launch(request: CaptureRequest, from: string, resuming: boolean): void {
    this.downloadAbort = new AbortController();
    if (this.snapshot.cancel_requested) this.downloadAbort?.abort();
    this.work = this.execute(request, from, resuming).catch((error: unknown) => {
      this.logger.error("capture cleanup failed", { error: messageOf(error) });
    });
  }

  private async execute(
    request: CaptureRequest,
    from: string,
    resuming: boolean,
  ): Promise<void> {
    // When a resume retries a failed day, drop it (and anything after it)
    // before the loop processes it again; otherwise the day would appear twice.
    const seedDays = resuming && !request.downloadId
      ? this.snapshot.days
          .filter((day) => day.day < from)
          .map((day) => ({ ...day }))
      : [];
    const seedTotals = totalsFromDays(seedDays);
    try {
      if (resuming && !request.downloadId) {
        // Keep the loop's progress pushes out of `seedDays`, which is also used
        // to build the final merged list.
        this.snapshot.days = [...seedDays];
        this.snapshot.completed_days = seedDays.length;
        this.snapshot.last_day = seedDays.at(-1) ?? null;
        this.snapshot.result = null;
        await this.persist();
      }
      const result = await this.loop.runBackfill(
        {
          mode: request.mode,
          rulesetId: request.rulesetId,
          from,
          to: request.to,
          maxDocumentsPerDay: request.maxDocumentsPerDay,
          force: request.force,
          deliver: request.deliver,
          download: request.downloadId
            ? { id: request.downloadId, retryDays: this.snapshot.retry_days ?? undefined }
            : undefined,
        },
        {
          onProgress: (progress) => this.applyProgress(progress),
          isCancelled: () => this.snapshot.cancel_requested,
          signal: this.downloadAbort?.signal,
          onDocuments: (progress) => {
            if (this.snapshot.state !== "running") return;
            this.snapshot.download_progress = progress;
            this.snapshot.current_day = progress[0]?.day ?? null;
          },
        },
      );
      if (this.snapshot.state === "interrupted") return;
      const days = request.downloadId ? this.snapshot.days : [...seedDays, ...result.days];
      const totals = request.downloadId ? totalsFromDays(days) : mergeTotals(seedTotals, result.totals);
      this.snapshot.result = {
        ...result,
        from: request.from,
        to: request.to,
        days,
        totals,
        started_at: resuming
          ? this.snapshot.started_at ?? result.started_at
          : result.started_at,
      };
      this.snapshot.days = days;
      this.snapshot.completed_days = days.length;
      this.snapshot.current_day = null;
      this.snapshot.finished_at = result.finished_at;
      this.snapshot.last_day = days.at(-1) ?? null;
      this.snapshot.state = result.cancelled ? "cancelled" : "completed";
      if (!result.cancelled) this.snapshot.retry_days = null;
      await this.persist();
      this.logger.info("backfill completed", {
        state: this.snapshot.state,
        days: days.length,
        purchases: totals.purchases,
        signals: totals.newSignals,
      });
    } catch (error) {
      if (this.snapshot.state === "interrupted") return;
      const message = messageOf(error);
      this.snapshot.state = error instanceof SecError && error.status === 403 ? "interrupted" : "failed";
      this.snapshot.error = message;
      this.snapshot.current_day = null;
      this.snapshot.finished_at = new Date().toISOString();
      this.logger.error("backfill failed", { error: message });
      await this.persist();
    } finally {
      this.snapshot.download_progress = [];
      await this.releaseTask();
    }
  }

  /**
   * Persist after every day. The loop awaits this hook, so the state on disk
   * always covers all days before the one currently running.
   */
  private async applyProgress(progress: BackfillProgress): Promise<void> {
    if (this.snapshot.state !== "running") return;
    this.snapshot.current_day = progress.currentDay;
    this.snapshot.completed_days = this.snapshot.days.length;
    const result = progress.result;
    if (!result) return;
    const index = this.snapshot.days.findIndex((day) => day.day === result.day);
    if (index === -1) this.snapshot.days.push(result);
    else this.snapshot.days[index] = result;
    if (this.snapshot.retry_days) {
      this.snapshot.retry_days = this.snapshot.retry_days.filter((day) => day !== result.day);
    }
    this.snapshot.last_day = result;
    this.snapshot.completed_days = this.snapshot.days.length;
    await this.persist();
  }

  private async restore(): Promise<void> {
    try {
      const raw = await this.db.getAppState(STATE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as PersistedCapture;
      if (
        !parsed ||
        parsed.version !== STATE_VERSION ||
        !parsed.snapshot ||
        !parsed.snapshot.request ||
        !Array.isArray(parsed.snapshot.days)
      ) {
        return;
      }
      this.snapshot = {
        ...initialSnapshot(),
        ...parsed.snapshot,
        cancel_requested: false,
        task: this.hold.snapshot(),
      };
      if (this.snapshot.state === "running") {
        this.snapshot.state = "interrupted";
        this.snapshot.error = "Process interrupted: resume from the console.";
        this.snapshot.current_day = null;
        this.snapshot.finished_at = this.snapshot.finished_at ?? new Date().toISOString();
        await this.persist();
      }
    } catch (error) {
      this.logger.warn("capture state restore failed", { error: messageOf(error) });
    }
  }

  private storedSnapshot(): StoredSnapshot {
    const s = this.snapshot;
    return {
      state: s.state,
      request: s.request ? { ...s.request } : null,
      total_days: s.total_days,
      completed_days: s.completed_days,
      current_day: s.current_day,
      started_at: s.started_at,
      finished_at: s.finished_at,
      error: s.error,
      last_day: s.last_day,
      days: s.days,
      result: s.result,
      retry_days: s.retry_days,
    };
  }

  private async persist(required = false): Promise<void> {
    const payload = JSON.stringify({
      version: STATE_VERSION,
      snapshot: this.storedSnapshot(),
    } satisfies PersistedCapture);
    const write = this.persistChain.then(() => this.db.setAppState(STATE_KEY, payload));
    this.persistChain = write.catch((error: unknown) => {
      this.logger.warn("capture state persist failed", { error: messageOf(error) });
    });
    await (required ? write : this.persistChain);
  }
}
