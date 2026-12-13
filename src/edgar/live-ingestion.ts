import type { AgentDb } from "../db-interface.ts";
import type { QueuedFiling } from "../db-records.ts";
import type { Purchase } from "../rules/types.ts";
import { SecError, type SecClient } from "./client.ts";
import { isPurchaseRecord } from "./form4.ts";

export type LiveFilingSource = Pick<SecClient, "discoverLatest" | "indexFilings" | "downloadFiling">;
type FilingQueue = Pick<
  AgentDb, "getAppState" | "setAppState" | "queueLiveFilings" | "pendingLiveFilings" |
    "stageLiveFiling" | "deferLiveFiling" | "markSeenFilings"
>;

const INDEX_CHECKPOINT = "edgar:live:last-index-day";
const DAY_MS = 86_400_000;

/** The feed is a discovery source. The durable queue owns which documents the budget is spent on. */
export async function discoverFilings(
  queue: FilingQueue,
  source: LiveFilingSource,
  maxPages: number,
  now = new Date(),
  signal?: AbortSignal,
): Promise<string[]> {
  const errors: string[] = [];
  try {
    await queue.queueLiveFilings(await source.discoverLatest(maxPages, { signal }));
  } catch {
    signal?.throwIfAborted();
    errors.push("sec_feed_discovery_failed");
  }
  try {
    // Wait until the previous US filing day has finished, even in winter.
    const lastClosed = new Date(now.getTime() - 32 * 3_600_000).toISOString().slice(0, 10);
    const checkpoint = await queue.getAppState(INDEX_CHECKPOINT);
    const end = Date.parse(`${lastClosed}T00:00:00Z`);
    const start = checkpoint ? Date.parse(`${checkpoint}T00:00:00Z`) + DAY_MS : end;
    if (!Number.isFinite(start)) throw new Error("Invalid EDGAR index checkpoint");
    for (let day = start; day <= end && day < start + 7 * DAY_MS; day += DAY_MS) {
      signal?.throwIfAborted();
      const date = new Date(day);
      const { filings } = await source.indexFilings(date, { signal });
      await queue.queueLiveFilings(filings.filter(({ accession, cik, filed }) => accession && cik && filed));
      await queue.setAppState(INDEX_CHECKPOINT, date.toISOString().slice(0, 10));
    }
  } catch {
    signal?.throwIfAborted();
    errors.push("sec_index_reconciliation_failed");
  }
  return errors;
}

export async function downloadQueuedFilings(
  queue: FilingQueue,
  source: Pick<LiveFilingSource, "downloadFiling">,
  limit: number,
  concurrency: number,
  signal?: AbortSignal,
): Promise<{ purchases: Purchase[]; filings: QueuedFiling[]; errors: string[] }> {
  const pending = await queue.pendingLiveFilings(limit);
  const batches: Array<{ filing: QueuedFiling; purchases: Purchase[] } | undefined> = [];
  const errors: string[] = [];
  let cursor = 0;
  const work = async () => {
    while (cursor < pending.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      const filing = pending[index]!;
      const { downloadedPurchases, ...reference } = filing;
      let purchases = downloadedPurchases;
      if (!purchases) {
        try {
          const rows = await source.downloadFiling(reference, { signal });
          purchases = rows.filter((row) => isPurchaseRecord(row) && row.issuerCik);
        } catch (error) {
          signal?.throwIfAborted();
          const code = error instanceof SecError && error.status ? `sec_http_${error.status}` : "sec_document_failed";
          errors.push(`${reference.accession}: ${code}`);
          await queue.deferLiveFiling(reference.accession, code);
          continue;
        }
      }
      if (purchases.length === 0) {
        await queue.markSeenFilings([{ ...reference, formType: reference.form }]);
      } else {
        if (!downloadedPurchases) await queue.stageLiveFiling(reference.accession, purchases);
        batches[index] = { filing: reference, purchases };
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(pending.length, concurrency) }, work));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
  return {
    purchases: batches.flatMap((batch) => batch?.purchases ?? []),
    filings: batches.flatMap((batch) => batch ? [batch.filing] : []),
    errors,
  };
}
