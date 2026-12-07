/**
 * SEC EDGAR client.
 *
 * Supports the two ingestion paths used by the reference ingestor: the latest
 * filings Atom feed and the daily form index. EDGAR requires an identifying
 * User-Agent and no more than 10 requests per second; the client also retries
 * transient failures and treats 404 as a missing document.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { parseForm4 } from "./form4.ts";
import type { Purchase } from "../rules/types.ts";
import { type FetchLike, truncate } from "../http.ts";
import type { Logger } from "../logger.ts";

const BASE = "https://www.sec.gov/Archives/";
const ATOM_URL = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&output=atom&count=100";
const FORM_TYPES = new Set(["4", "4/A"]);
const MAX_ATTEMPTS = 5;

interface SecRequestOptions {
  signal?: AbortSignal;
  onRetry?: () => void;
}

function retryAfter(header: string | null): number {
  if (!header) return 0;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(ms, 0) : 0;
}

export interface SecFiling {
  form: string;
  accession: string;
  cik: string;
  filed: string;
  href: string;
}

export type DownloadFiling = Pick<SecFiling, "accession" | "cik" | "filed">;

export interface IndexRow {
  form: string;
  company: string;
  cik: string;
  date: string;
  file: string;
}

export interface DayCapture {
  day: string;
  indexRows: number;
  form4Filings: number;
  documents: number;
  /** Documents that could not be fetched after retries. */
  documentErrors: number;
  indexMs: number;
  documentsMs: number;
  filings: SecFiling[];
  purchases: Purchase[];
}

export class SecError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "SecError";
    this.status = status;
  }
}

export function accessionFromPath(path: string): string {
  return path.split("/").at(-1)?.replace(/\.txt$/, "") ?? "";
}

export function parseIndex(text: string): IndexRow[] {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((line) => line.startsWith("---"));
  if (header < 0) return [];
  const rows: IndexRow[] = [];
  for (const line of lines.slice(header + 1)) {
    const match = /^(\S+(?: \S+)*?)\s{2,}(.+?)\s{2,}(\d+)\s+(\d{8})\s+(\S+)\s*$/.exec(line);
    if (!match) continue;
    const [, form, company, cik, date, file] = match;
    if (!form || !company || !cik || !date || !file) continue;
    rows.push({
      form: form.trim(),
      company: company.trim(),
      cik,
      date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
      file,
    });
  }
  return rows;
}

/**
 * The Atom summary is HTML escaped (`&lt;b&gt;Filed:&lt;/b&gt; 2026-11-30`),
 * so the tags must be decoded before they can be stripped and searched.
 */
function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/**
 * Parse the latest-filings Atom feed. Entries are returned as they appear:
 * the SEC feed can contain the same accession more than once, and callers must
 * deduplicate only after checking the raw page size (see `pollLatest`).
 */
export function parseAtom(text: string): SecFiling[] {
  const filings: SecFiling[] = [];
  const entryPattern = /<entry>([\s\S]*?)<\/entry>/gi;
  for (const match of text.matchAll(entryPattern)) {
    const block = match[1] ?? "";
    const accession = /accession-number=([^<\s"'&]+)/.exec(block)?.[1] ?? "";
    if (!accession) continue;
    const form = /<category[^>]*term="([^"]+)"/i.exec(block)?.[1] ?? "";
    const href = /<link[^>]*href="([^"]+)"/i.exec(block)?.[1] ?? "";
    const summary = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(block)?.[1] ?? "";
    const summaryText = decodeHtmlEntities(summary).replace(/<[^>]+>/g, " ");
    const filed =
      /Filed:\s*(\d{4}-\d{2}-\d{2})/i.exec(summaryText)?.[1] ??
      /<updated>\s*(\d{4}-\d{2}-\d{2})/i.exec(block)?.[1] ??
      "";
    const cik = /\/edgar\/data\/(\d+)\//.exec(href)?.[1] ?? "";
    filings.push({ form, accession, cik, filed, href });
  }
  return filings;
}

export interface SecClientOptions {
  userAgent: string;
  fetchImpl?: FetchLike;
  logger: Logger;
  maxRps?: number;
  /** Parallel Form 4 downloads; the global rate limit still applies. */
  concurrency?: number;
  timeoutMs?: number;
}

export class SecClient {
  private readonly userAgent: string;
  private readonly fetchImpl: FetchLike;
  private readonly logger: Logger;
  private readonly minIntervalMs: number;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  /** The next permitted request start, and any server-imposed cooldown. */
  private nextRequestAt = 0;
  private cooldownUntil = 0;

  constructor(options: SecClientOptions) {
    if (!options.userAgent || !options.userAgent.includes("@")) {
      throw new SecError(
        'SEC_USER_AGENT must contain a name and an email, for example "Outsiders Agent alberto@example.com".',
      );
    }
    this.userAgent = options.userAgent;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger.child("edgar");
    const rps = Math.max(1, Math.min(options.maxRps ?? 8, 10));
    this.minIntervalMs = Math.ceil(1000 / rps);
    this.concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 10));
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async throttle(signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      const now = Date.now();
      const wait = Math.max(this.nextRequestAt, this.cooldownUntil) - now;
      if (wait <= 0) {
        this.nextRequestAt = now + this.minIntervalMs;
        return;
      }
      // Recheck after waiting: another worker may have received Retry-After.
      await sleep(Math.min(wait, 2_147_483_647), undefined, { signal });
    }
  }

  private async get(url: string, { signal, onRetry }: SecRequestOptions = {}): Promise<string | null> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      await this.throttle(signal);
      const backoff = Math.round(1000 * 2 ** attempt * (0.5 + Math.random() * 0.5));
      try {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        const response = await this.fetchImpl(url, {
          headers: {
            "User-Agent": this.userAgent,
            Accept: "application/xml,text/xml,text/html;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip, deflate",
          },
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        if (response.status === 200) return await response.text();
        if (response.status === 404) return null;
        if (response.status === 403) {
          const body = await response.text();
          // SEC returns 403 with the automated-tool page for a bad User-Agent
          // and 403 with an S3 AccessDenied XML for a missing daily index or
          // document (weekends, holidays). Only the former is an error.
          if (!/<Code>\s*AccessDenied\s*<\/Code>/i.test(body)) {
            throw new SecError(
              "EDGAR blocked access (403). Check SEC_USER_AGENT or wait for the SEC to lift the block.",
              403,
            );
          }
          this.logger.debug("EDGAR document not found", { url, status: 403 });
          return null;
        }
        lastError = new SecError(`EDGAR returned HTTP ${response.status} for ${url}`, response.status);
        const transient = response.status === 429 || response.status === 408 ||
          (response.status >= 500 && response.status < 600);
        if (!transient) throw lastError;
        const delay = retryAfter(response.headers.get("retry-after"));
        if (response.status === 429 || delay > 0) {
          this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.max(backoff, delay));
        }
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof SecError) throw error;
        lastError = error;
      }
      if (attempt === MAX_ATTEMPTS - 1) break;
      onRetry?.();
      this.logger.warn("retrying EDGAR request", {
        attempt: attempt + 1,
        backoff_ms: backoff,
        reason: lastError instanceof Error ? lastError.message : String(lastError),
      });
      await sleep(backoff, undefined, { signal });
    }
    throw lastError instanceof Error ? lastError : new SecError(`EDGAR request failed for ${url}`);
  }

  async latestFilings(start = 0, options?: SecRequestOptions): Promise<SecFiling[]> {
    const url = start > 0 ? `${ATOM_URL}&start=${start}` : ATOM_URL;
    const text = await this.get(url, options);
    return text ? parseAtom(text) : [];
  }

  async dailyIndex(day: Date, options?: SecRequestOptions): Promise<IndexRow[]> {
    const quarter = Math.floor(day.getUTCMonth() / 3) + 1;
    const stamp = day.toISOString().slice(0, 10).replace(/-/g, "");
    const url = `${BASE}edgar/daily-index/${day.getUTCFullYear()}/QTR${quarter}/form.${stamp}.idx`;
    const text = await this.get(url, options);
    if (text === null) return [];
    if (!/^---/m.test(text)) throw new SecError("Unrecognized EDGAR daily index");
    return parseIndex(text);
  }

  async filing(pathOrUrl: string, options?: SecRequestOptions): Promise<string | null> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${BASE}${pathOrUrl}`;
    return this.get(url, options);
  }

  filingUrl(cik: string, accession: string): string {
    const issuerCik = cik.replace(/^0+/, "");
    const compact = accession.replace(/-/g, "");
    return `${BASE}edgar/data/${issuerCik}/${compact}/${accession}.txt`;
  }

  async downloadFiling(filing: DownloadFiling, options?: SecRequestOptions): Promise<Purchase[]> {
    const text = await this.get(this.filingUrl(filing.cik, filing.accession), options);
    if (text === null) throw new SecError("Form 4 document not found", 404);
    return parseForm4(text, { accession: filing.accession, filed: filing.filed, requireDocument: true });
  }

  private async documentsToPurchases(
    filings: readonly SecFiling[],
    limit: number,
    options?: SecRequestOptions,
  ): Promise<{
    purchases: Purchase[];
    documents: number;
    documentErrors: number;
    filings: SecFiling[];
  }> {
    const queue = filings
      .filter((filing) => FORM_TYPES.has(filing.form) && filing.cik && filing.accession)
      .slice(0, Math.max(0, limit));
    const results: Array<{ index: number; filing: SecFiling; purchases: Purchase[] }> = [];
    let cursor = 0;
    let documentErrors = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        options?.signal?.throwIfAborted();
        const index = cursor;
        cursor += 1;
        if (index >= queue.length) return;
        const filing = queue[index];
        if (!filing) return;
        try {
          const text = await this.filing(this.filingUrl(filing.cik, filing.accession), options);
          if (!text) continue;
          results.push({
            index,
            filing,
            purchases: parseForm4(text, {
              accession: filing.accession,
              filed: filing.filed,
            }),
          });
        } catch (error) {
          options?.signal?.throwIfAborted();
          // One bad document must not fail the whole day: keep the rest of
          // the batch and report the failure in the day result.
          documentErrors += 1;
          this.logger.warn("Form 4 fetch failed", {
            accession: filing.accession,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };

    const workerCount = Math.min(this.concurrency, queue.length);
    const workers = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    for (const result of workers) if (result.status === "rejected") throw result.reason;

    results.sort((a, b) => a.index - b.index);
    const purchases: Purchase[] = [];
    const fetchedFilings: SecFiling[] = [];
    for (const result of results) {
      fetchedFilings.push(result.filing);
      purchases.push(...result.purchases);
    }
    this.logger.info("fetched Form 4 documents", {
      documents: queue.length,
      fetched: fetchedFilings.length,
      failed: documentErrors,
      records: purchases.length,
      concurrency: this.concurrency,
    });
    return {
      purchases,
      documents: queue.length,
      documentErrors,
      filings: fetchedFilings,
    };
  }

  async discoverLatest(maxPages = 10, options?: SecRequestOptions): Promise<SecFiling[]> {
    const raw: SecFiling[] = [];
    const pages = Math.max(1, Math.min(maxPages, 100));
    for (let page = 0; page < pages; page += 1) {
      const batch = await this.latestFilings(page * 100, options);
      if (batch.length === 0) break;
      raw.push(...batch);
      if (batch.length < 100) break;
    }
    // Deduplicate only after the page-size checks: the feed repeats some
    // accessions, and deduplicating first made a full 100-entry page look
    // shorter than 100 and stopped the pagination after the first page.
    const filings: SecFiling[] = [];
    const seen = new Set<string>();
    for (const filing of raw) {
      if (!FORM_TYPES.has(filing.form) || !filing.cik || !filing.accession ||
        !filing.filed || seen.has(filing.accession)) continue;
      seen.add(filing.accession);
      filings.push(filing);
    }
    return filings;
  }

  async pollLatest(limit = 20, maxPages = 10): Promise<Purchase[]> {
    return (await this.documentsToPurchases(await this.discoverLatest(maxPages), limit)).purchases;
  }

  /**
   * Capture a single historical day from the EDGAR daily index. Weekends and
   * holidays return an empty batch because EDGAR has no index file for them.
   */
  async captureDay(day: Date, limit = 200, options?: SecRequestOptions): Promise<DayCapture> {
    const stamp = day.toISOString().slice(0, 10);
    const indexStartedAt = Date.now();
    const { indexRows, filings } = await this.indexFilings(day, options);
    const indexMs = Date.now() - indexStartedAt;
    const documentsStartedAt = Date.now();
    const result = await this.documentsToPurchases(filings, limit, options);
    const documentsMs = Date.now() - documentsStartedAt;
    return {
      day: stamp,
      indexRows,
      form4Filings: filings.length,
      documents: result.documents,
      documentErrors: result.documentErrors,
      indexMs,
      documentsMs,
      filings: result.filings,
      purchases: result.purchases,
    };
  }

  async indexFilings(day: Date, options?: SecRequestOptions): Promise<{ indexRows: number; filings: SecFiling[] }> {
    const rows = await this.dailyIndex(day, options);
    return {
      indexRows: rows.length,
      filings: rows.filter((row) => FORM_TYPES.has(row.form)).map((row) => ({
        form: row.form,
        accession: accessionFromPath(row.file),
        cik: row.cik,
        filed: row.date,
        href: `${BASE}${row.file}`,
      })),
    };
  }

  async fetchDay(day: Date, limit = 200): Promise<Purchase[]> {
    return (await this.captureDay(day, limit)).purchases;
  }
}

export function describeSecError(error: unknown): string {
  if (error instanceof SecError) return error.message;
  if (error instanceof Error) return truncate(error.message);
  return truncate(String(error));
}
