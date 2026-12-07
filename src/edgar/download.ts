import type { BackfillDay } from "../agent/loop.ts";
import type { AgentDb } from "../db-interface.ts";
import type { Purchase } from "../rules/types.ts";
import { describeSecError, SecError, type DownloadFiling, type SecClient } from "./client.ts";
import { isPurchaseRecord } from "./form4.ts";

export interface DownloadProgress {
  day: string;
  total: number;
  downloaded: number;
  failed: number;
  retrying: number;
}

interface DayPlan {
  indexRows: number;
  form4Filings: number;
  indexMs: number;
  filings: DownloadFiling[];
}

interface DownloadOptions {
  jobId: string;
  days: readonly string[];
  maxDocumentsPerDay: number;
  concurrency: number;
  retryFailedOnly: boolean;
  signal?: AbortSignal;
  onDocuments?: (progress: DownloadProgress[]) => void;
  onDay: (day: BackfillDay) => void | Promise<void>;
}

async function planDay(
  db: AgentDb,
  sec: HistoricalSource,
  jobId: string,
  day: string,
  limit: number,
  signal: AbortSignal,
): Promise<DayPlan> {
  const key = `edgar:download:${jobId}:${day}`;
  const stored = await db.getAppState(key);
  if (stored) return JSON.parse(stored) as DayPlan;

  const start = Date.now();
  const { indexRows, filings } = await sec.indexFilings(new Date(`${day}T00:00:00.000Z`), { signal });
  const selected = new Map<string, DownloadFiling>();
  for (const { accession, cik, filed } of filings) {
    if (selected.size >= limit) break;
    if (cik && accession && !selected.has(accession)) {
      selected.set(accession, { accession, cik, filed });
    }
  }
  const plan = { indexRows, form4Filings: filings.length, indexMs: Date.now() - start, filings: [...selected.values()] };
  await db.setAppState(key, JSON.stringify(plan));
  return plan;
}

type HistoricalSource = Pick<SecClient, "indexFilings" | "downloadFiling">;

export async function downloadDateRange(db: AgentDb, sec: HistoricalSource, options: DownloadOptions): Promise<void> {
  for (let offset = 0; offset < options.days.length; offset += 2) {
    await downloadPair(db, sec, options, options.days.slice(offset, offset + 2));
  }
}

async function downloadPair(db: AgentDb, sec: HistoricalSource, options: DownloadOptions, days: readonly string[]) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();

  // Stop assigning work on the first fatal error, then wait for every worker
  // before releasing the job lock or closing the database.
  async function settle<T>(tasks: Array<() => Promise<T>>): Promise<T[]> {
    const results = await Promise.allSettled(tasks.map(async (task) => {
      try {
        return await task();
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    }));
    signal.throwIfAborted();
    return results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  }

  const { jobId } = options;
  const batches = await settle(days.map((day) => async () => {
    const started = Date.now();
    const plan = await planDay(db, sec, jobId, day, options.maxDocumentsPerDay, signal);
    const outcomes = new Map((await db.filingDownloadOutcomes(jobId, day)).map((outcome) => [outcome.accession, outcome]));
    const completed = plan.filings.flatMap(({ accession }) => {
      const outcome = outcomes.get(accession);
      return outcome ? [outcome] : [];
    });
    const pending = plan.filings.filter(({ accession }) => {
      const outcome = outcomes.get(accession);
      return options.retryFailedOnly ? Boolean(outcome?.error) : !outcome;
    });
    const failed = completed.filter((outcome) => outcome.error !== null).length;
    const progress: DownloadProgress = {
      day,
      total: plan.filings.length,
      downloaded: completed.length - failed,
      failed: options.retryFailedOnly ? 0 : failed,
      retrying: 0,
    };
    return {
      day, plan, started, pending, progress,
      purchases: completed.reduce((total, outcome) => total + outcome.purchases, 0),
    };
  }));

  const report = () => options.onDocuments?.(batches.map(({ progress }) => ({ ...progress })));
  report();
  const queue: Array<{ batch: (typeof batches)[number]; filing: DownloadFiling }> = [];
  for (let index = 0; index < Math.max(...batches.map(({ pending }) => pending.length)); index += 1) {
    for (const batch of batches) {
      const filing = batch.pending[index];
      if (filing) queue.push({ batch, filing });
    }
  }
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      signal.throwIfAborted();
      const item = queue[cursor++];
      if (!item) return;
      const { batch, filing } = item;
      const { progress } = batch;
      let retrying = false;
      let result: { purchases: readonly Purchase[] } | { error: string };
      try {
        const purchases = await sec.downloadFiling(filing, {
          signal,
          onRetry: () => {
            if (retrying) return;
            retrying = true;
            progress.retrying += 1;
            report();
          },
        });
        result = { purchases: purchases.filter((purchase) => isPurchaseRecord(purchase) && purchase.issuerCik) };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SecError && error.status === 403) throw error;
        result = { error: describeSecError(error) };
      }
      const outcome = await db.recordFilingDownload(jobId, batch.day, filing.accession, result);
      if (retrying) progress.retrying -= 1;
      if (outcome.error === null) progress.downloaded += 1;
      else progress.failed += 1;
      batch.purchases += outcome.purchases;
      report();
    }
  };

  const downloadStarted = Date.now();
  await settle(Array.from({ length: Math.min(options.concurrency, queue.length) }, () => worker));
  for (const { day, plan, started, progress, purchases } of batches) {
    // Do not mark a partially processed day complete when cancelled.
    signal.throwIfAborted();
    await options.onDay({
      day, index_rows: plan.indexRows, form4_filings: plan.form4Filings,
      documents: progress.total, document_errors: progress.failed,
      purchases, new_candidates: 0, new_signals: 0, duplicates: 0, delivered: 0, skipped: false,
      error: progress.failed ? `${progress.failed} documents not downloaded` : null,
      index_ms: plan.indexMs, documents_ms: Date.now() - downloadStarted,
      pipeline_ms: 0, total_ms: Date.now() - started,
    });
  }
}
