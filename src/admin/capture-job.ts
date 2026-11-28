/**
 * In-memory controller for the admin date-range capture.
 *
 * A capture is a long-running EDGAR replay: one HTTP request per daily index
 * plus one document fetch per Form 4. It runs in the background and the admin
 * page polls this controller for progress. Only one capture can run at a time,
 * and the AgentLoop holds its scheduler lock for the entire range.
 */

import type { AppConfig } from "../config.ts";
import type { AgentLoop } from "../agent/loop.ts";
import type { BackfillDay, BackfillProgress, BackfillResult } from "../agent/loop.ts";
import type { Logger } from "../logger.ts";

export type CaptureState = "idle" | "running" | "completed" | "failed" | "cancelled";

export interface CaptureRequest {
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

export interface CaptureJobDeps {
  config: AppConfig;
  loop: AgentLoop;
  logger: Logger;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function validIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time)) return false;
  return new Date(time).toISOString().slice(0, 10) === value;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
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
  };
}

function dayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  return Math.floor((end - start) / 86_400_000) + 1;
}

export class CaptureJobManager {
  private readonly config: AppConfig;
  private readonly loop: AgentLoop;
  private readonly logger: Logger;
  private snapshot: CaptureSnapshot = initialSnapshot();

  constructor(deps: CaptureJobDeps) {
    this.config = deps.config;
    this.loop = deps.loop;
    this.logger = deps.logger.child("capture");
  }

  status(): CaptureSnapshot {
    return {
      ...this.snapshot,
      days: [...this.snapshot.days],
      request: this.snapshot.request ? { ...this.snapshot.request } : null,
    };
  }

  cancel(): CaptureSnapshot {
    if (this.snapshot.state === "running") {
      this.snapshot.cancel_requested = true;
      this.logger.info("backfill cancellation requested");
    }
    return this.status();
  }

  start(input: unknown): CaptureSnapshot {
    if (this.snapshot.state === "running") {
      throw new CaptureError("capture_running", "Una cattura è già in corso.", 409);
    }

    const body = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const from = body["from"];
    const to = body["to"];
    if (!validIsoDate(from) || !validIsoDate(to)) {
      throw new CaptureError("invalid_dates", "Usa date nel formato YYYY-MM-DD.");
    }
    if (from > to) {
      throw new CaptureError("invalid_range", "La data iniziale deve precedere quella finale.");
    }
    if (to > todayUtc()) {
      throw new CaptureError("future_date", "La data finale non può essere nel futuro.");
    }
    const totalDays = dayCount(from, to);
    if (totalDays > this.config.admin.captureMaxDays) {
      throw new CaptureError(
        "range_too_long",
        `L'intervallo supera il massimo di ${this.config.admin.captureMaxDays} giorni.`,
      );
    }

    const requestedLimit =
      typeof body["max_documents_per_day"] === "number"
        ? body["max_documents_per_day"]
        : this.config.admin.captureMaxDocumentsPerDay;
    const maxDocumentsPerDay = Math.trunc(Number(requestedLimit));
    if (
      !Number.isFinite(maxDocumentsPerDay) ||
      maxDocumentsPerDay < 1 ||
      maxDocumentsPerDay > this.config.admin.captureMaxDocumentsPerDay
    ) {
      throw new CaptureError(
        "invalid_document_limit",
        `Il limite documenti per giorno deve essere tra 1 e ${this.config.admin.captureMaxDocumentsPerDay}.`,
      );
    }

    if (this.config.mockMode) {
      throw new CaptureError(
        "capture_unavailable",
        "Il backfill richiede MOCK_MODE=false e un SEC_USER_AGENT valido.",
        409,
      );
    }

    const scheduler = this.loop.schedulerStatus();
    if (!scheduler.edgar_configured) {
      throw new CaptureError(
        "capture_unavailable",
        "EDGAR non è configurato: imposta SEC_USER_AGENT e riavvia l'agente.",
        409,
      );
    }

    const request: CaptureRequest = {
      from,
      to,
      maxDocumentsPerDay,
      force: body["force"] === true,
      deliver: body["deliver"] === true,
    };
    this.snapshot = {
      ...initialSnapshot(),
      state: "running",
      request,
      total_days: totalDays,
      started_at: new Date().toISOString(),
    };
    this.logger.info("backfill started", {
      from,
      to,
      days: totalDays,
      max_documents_per_day: maxDocumentsPerDay,
      force: request.force,
      deliver: request.deliver,
    });
    void this.execute(request);
    return this.status();
  }

  private async execute(request: CaptureRequest): Promise<void> {
    try {
      const result = await this.loop.runBackfill(
        {
          from: request.from,
          to: request.to,
          maxDocumentsPerDay: request.maxDocumentsPerDay,
          force: request.force,
          deliver: request.deliver,
        },
        {
          onProgress: (progress) => this.applyProgress(progress),
          isCancelled: () => this.snapshot.cancel_requested,
        },
      );
      this.snapshot.result = result;
      this.snapshot.days = [...result.days];
      this.snapshot.completed_days = result.days.length;
      this.snapshot.current_day = null;
      this.snapshot.finished_at = result.finished_at;
      this.snapshot.last_day = result.days.at(-1) ?? null;
      this.snapshot.state = result.cancelled ? "cancelled" : "completed";
      this.logger.info("backfill completed", {
        state: this.snapshot.state,
        days: result.days.length,
        purchases: result.totals.purchases,
        signals: result.totals.newSignals,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.snapshot.state = "failed";
      this.snapshot.error = message;
      this.snapshot.finished_at = new Date().toISOString();
      this.logger.error("backfill failed", { error: message });
    }
  }

  private applyProgress(progress: BackfillProgress): void {
    this.snapshot.total_days = progress.totalDays;
    this.snapshot.completed_days = progress.completedDays;
    this.snapshot.current_day = progress.currentDay;
    if (progress.result) {
      this.snapshot.days.push(progress.result);
      this.snapshot.last_day = progress.result;
    }
  }
}
