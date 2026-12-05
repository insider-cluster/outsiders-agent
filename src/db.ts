/**
 * SQLite persistence using Node 24's built in node:sqlite.
 *
 * Tables:
 * - purchases: normalized Form 4 rows, needed for window queries;
 * - signals: published signal payloads, one row per deterministic event id;
 * - seen_filings: accession-level ingestion dedup;
 * - deliveries: per-chunk Telegram delivery state, so retries resume;
 * - evals: 20/40/60 trading day returns;
 * - correlation_state: cluster/single dedup with expiry.
 *
 * The schema is idempotent and created on open. Tests use :memory:.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { EvalCohort, EvalFilters, FilingDownloadOutcome, SignalFilters } from "./db-interface.ts";
import { likePattern, signalListSearch, signalTextSearch } from "./db-search.ts";
import {
  FILING_DOWNLOAD_SCHEMA, LIST_FILING_DOWNLOADS, RECORD_FILING_DOWNLOAD, UPDATE_FILING_PURCHASES,
} from "./edgar/download-sql.ts";
import { latestTradeDate, normalizePriority, REASON_CODES } from "./rules/types.ts";
import type {
  CandidateStatus,
  CorrelationState,
  Purchase,
  ReasonCode,
  SignalEvent,
} from "./rules/types.ts";
import { EVAL_HORIZONS_SQL, HORIZONS, type Horizon } from "./eval/returns.ts";

type SqlValue = string | number | bigint | null | Uint8Array;
type Row = Record<string, SqlValue>;

function asRows<T>(value: unknown): T[] {
  return value as T[];
}

function purchaseId(purchase: Purchase): string {
  return createHash("sha1")
    .update(
      [
        purchase.accession,
        purchase.ownerCik,
        purchase.tradeDate,
        purchase.code,
        purchase.shares,
        purchase.price,
        purchase.sharesAfter,
      ].join("|"),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}

export interface DeliveryInput {
  eventId: string;
  channel: string;
  chunkIndex: number;
  status: "sent" | "mock" | "failed" | "skipped";
  messageId?: string | null;
  error?: string | null;
}

export interface EvalRow {
  filingDate?: string;
  eventId: string;
  ticker: string;
  horizon: number;
  entryDate: string;
  entryPrice: number;
  returnPct: number | null;
  spyReturnPct: number | null;
  excessPct: number | null;
  source: "yahoo" | "synthetic";
  evaluatedAt: string;
}

export interface EvalSummary {
  total: number;
  comparable: number;
  avgReturn: number | null;
  avgExcess: number | null;
}

export interface EvalResult extends EvalRow {
  status: EvalCohort | null;
}

export interface DbStats {
  signals: number;
  purchases: number;
  seenFilings: number;
  deliveredSignals: number;
  evals: number;
  candidates: number;
  pendingCandidates: number;
  decisions: number;
  lastSignalAt: string | null;
}

export interface DeliveryRow {
  eventId: string;
  channel: string;
  chunkIndex: number;
  status: "sent" | "mock" | "failed" | "skipped";
  messageId: string | null;
  attempts: number;
  lastError: string | null;
  updatedAt: string;
}

export interface AdminCounts {
  candidates: Record<string, number>;
  decisions: Record<string, number>;
  deliveries: Record<string, number>;
  signals: Record<string, number>;
  purchases: number;
  purchasesLast7d: number;
  lastPurchaseTradeDate: string | null;
  lastCandidateAt: string | null;
  lastDecisionAt: string | null;
}

export interface CandidateRow {
  eventId: string;
  event: SignalEvent;
  baseScore: number;
  weightedScore: number;
  reasonCodes: ReasonCode[];
  accession: string;
  tradeDate: string;
  filed: string;
  createdAt: string;
  status: CandidateStatus;
  updatedAt: string;
}

export interface NewsRow {
  eventId: string;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  relevance: number;
  reason: string;
  createdAt: string;
}

export interface WeightRow {
  code: string;
  value: number;
  samples: number;
  updatedAt: string;
}

export interface WeightChange {
  code: string;
  oldValue: number;
  newValue: number;
  samples: number;
}

export interface FeedbackApplication {
  applied: boolean;
  changes: WeightChange[];
}

export interface AgentDecisionInput {
  eventId: string;
  stage: "triage" | "news" | "final";
  action: string;
  priority: string;
  confidence: number;
  rationale: string;
  model: string;
  promptVersion: string;
  fallback: boolean;
  inputSummary: Record<string, unknown>;
  output: Record<string, unknown>;
}

export interface AgentDecisionRow extends AgentDecisionInput {
  decisionId: string;
  createdAt: string;
  ticker: string;
  secUrl: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS purchases (
  id TEXT PRIMARY KEY,
  accession TEXT NOT NULL,
  filed TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  issuer_name TEXT NOT NULL,
  ticker TEXT NOT NULL,
  owner_cik TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  role TEXT NOT NULL,
  officer_title TEXT NOT NULL,
  is_director INTEGER NOT NULL,
  is_officer INTEGER NOT NULL,
  is_ten_percent INTEGER NOT NULL,
  trade_date TEXT NOT NULL,
  code TEXT NOT NULL,
  shares REAL NOT NULL,
  price REAL NOT NULL,
  acquired_disposed TEXT NOT NULL,
  shares_after REAL NOT NULL,
  ownership_json TEXT,
  plan_10b5_1 INTEGER NOT NULL,
  market TEXT NOT NULL,
  value REAL NOT NULL,
  stake_change_pct REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchases_issuer_window
  ON purchases (issuer_cik, trade_date, code);
CREATE INDEX IF NOT EXISTS idx_purchases_owner
  ON purchases (owner_cik, issuer_cik, trade_date);
CREATE INDEX IF NOT EXISTS idx_purchases_filed ON purchases (filed);

CREATE TABLE IF NOT EXISTS signals (
  event_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ticker TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  issuer_name TEXT NOT NULL,
  window_days INTEGER NOT NULL,
  insider_count INTEGER NOT NULL,
  total_value REAL NOT NULL,
  score INTEGER NOT NULL,
  priority TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'alert',
  eval_checked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signals_generated ON signals (generated_at DESC);
CREATE INDEX IF NOT EXISTS idx_signals_ticker ON signals (ticker, generated_at DESC);

CREATE TABLE IF NOT EXISTS seen_filings (
  accession TEXT PRIMARY KEY,
  form_type TEXT NOT NULL,
  filed TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  event_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  status TEXT NOT NULL,
  message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (event_id, channel, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries (status, channel);

CREATE TABLE IF NOT EXISTS evals (
  event_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  horizon INTEGER NOT NULL,
  filing_date TEXT,
  entry_date TEXT NOT NULL,
  entry_price REAL NOT NULL,
  return_pct REAL,
  spy_return_pct REAL,
  excess_pct REAL,
  source TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  PRIMARY KEY (event_id, horizon)
);
CREATE INDEX IF NOT EXISTS idx_evals_horizon_recent ON evals (horizon, evaluated_at DESC, event_id);

CREATE TABLE IF NOT EXISTS correlation_state (
  state_key TEXT PRIMARY KEY,
  issuer_key TEXT NOT NULL,
  last_count INTEGER NOT NULL,
  last_total REAL NOT NULL,
  last_event_id TEXT NOT NULL,
  last_published_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_state (
  state_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS candidates (
  event_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  base_score INTEGER NOT NULL,
  weighted_score INTEGER NOT NULL,
  reason_codes TEXT NOT NULL,
  accession TEXT NOT NULL,
  trade_date TEXT NOT NULL DEFAULT '',
  filed TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_candidates_status
  ON candidates (status, weighted_score DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS news_items (
  event_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  source TEXT NOT NULL,
  published_at TEXT NOT NULL,
  relevance INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (event_id, url)
);
CREATE INDEX IF NOT EXISTS idx_news_event ON news_items (event_id, relevance DESC);

CREATE TABLE IF NOT EXISTS agent_decisions (
  decision_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  action TEXT NOT NULL,
  priority TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  rationale TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  fallback INTEGER NOT NULL,
  input_summary TEXT NOT NULL,
  output TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_created ON agent_decisions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_action ON agent_decisions (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_event ON agent_decisions (event_id, created_at ASC);

CREATE TABLE IF NOT EXISTS weights (
  code TEXT PRIMARY KEY,
  value REAL NOT NULL DEFAULT 1.0,
  samples INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weight_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  old_value REAL NOT NULL,
  new_value REAL NOT NULL,
  event_id TEXT NOT NULL,
  horizon INTEGER NOT NULL,
  excess_pct REAL NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_weight_history_code ON weight_history (code, created_at DESC);

CREATE TABLE IF NOT EXISTS feedback_applied (
  event_id TEXT NOT NULL,
  horizon INTEGER NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (event_id, horizon)
);
`;

export class OutsidersDb {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(resolve(path)), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this.db.exec(FILING_DOWNLOAD_SCHEMA);
    const signalColumns = asRows<Row>(this.db.prepare("PRAGMA table_info(signals)").all());
    if (!signalColumns.some((column) => column["name"] === "eval_checked_at")) {
      this.db.exec("ALTER TABLE signals ADD COLUMN eval_checked_at TEXT");
    }
    const evalColumns = asRows<Row>(this.db.prepare("PRAGMA table_info(evals)").all());
    if (!evalColumns.some((column) => column["name"] === "filing_date")) {
      this.db.exec("ALTER TABLE evals ADD COLUMN filing_date TEXT");
    }
    this.migrateSignalsStatus();
    this.migrateCandidateDates();
    const purchaseColumns = asRows<Row>(this.db.prepare("PRAGMA table_info(purchases)").all());
    if (!purchaseColumns.some((column) => column["name"] === "ownership_json")) {
      this.db.exec("ALTER TABLE purchases ADD COLUMN ownership_json TEXT");
    }
    this.ensureDefaultWeights();
  }

  /**
   * Additive migration for databases created before the agent decision layer.
   * `PRAGMA table_info` makes it idempotent; existing signals stay `alert`.
   */
  private migrateSignalsStatus(): void {
    const columns = asRows<Row>(this.db.prepare("PRAGMA table_info(signals)").all());
    if (!columns.some((column) => String(column["name"]) === "status")) {
      this.db.exec("ALTER TABLE signals ADD COLUMN status TEXT NOT NULL DEFAULT 'alert'");
    }
  }

  /**
   * Additive migration for candidates created before the filing and trade dates
   * were stored. Existing rows keep empty dates and fall back to `created_at`
   * when the admin table is sorted.
   */
  private migrateCandidateDates(): void {
    const columns = asRows<Row>(this.db.prepare("PRAGMA table_info(candidates)").all());
    const names = new Set(columns.map((column) => String(column["name"])));
    if (!names.has("trade_date")) {
      this.db.exec("ALTER TABLE candidates ADD COLUMN trade_date TEXT NOT NULL DEFAULT ''");
    }
    if (!names.has("filed")) {
      this.db.exec("ALTER TABLE candidates ADD COLUMN filed TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_candidates_filed ON candidates (filed DESC, trade_date DESC)",
    );
  }

  private ensureDefaultWeights(): void {
    const statement = this.db.prepare(
      "INSERT OR IGNORE INTO weights (code, value, samples, updated_at) VALUES (?, 1.0, 0, ?)",
    );
    const now = new Date().toISOString();
    for (const code of REASON_CODES) statement.run(code, now);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  ping(): boolean {
    try {
      this.db.prepare("SELECT 1 AS ok").get();
      return true;
    } catch {
      return false;
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = work();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  // ---------------------------------------------------------------- purchases

  insertPurchases(purchases: readonly Purchase[]): number {
    if (purchases.length === 0) return 0;
    return this.transaction(() => this.insertPurchaseRows(purchases));
  }

  private insertPurchaseRows(purchases: readonly Purchase[]): number {
    if (purchases.length === 0) return 0;
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO purchases (
        id, accession, filed, issuer_cik, issuer_name, ticker, owner_cik, owner_name,
        role, officer_title, is_director, is_officer, is_ten_percent, trade_date,
        code, shares, price, acquired_disposed, shares_after, plan_10b5_1, market,
        value, stake_change_pct, created_at, ownership_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const fillMissingMetadata = this.db.prepare(`
      UPDATE purchases SET ownership_json = COALESCE(ownership_json, ?),
        filed = COALESCE(NULLIF(filed, ''), ?)
      WHERE id = ? AND ((ownership_json IS NULL AND ? IS NOT NULL) OR (filed = '' AND ? <> ''))
    `);
    const now = new Date().toISOString();
    let inserted = 0;
    for (const purchase of purchases) {
      const id = purchaseId(purchase);
      const ownership = purchase.ownership ? JSON.stringify(purchase.ownership) : null;
      const result = statement.run(
        id,
        purchase.accession,
        purchase.filed,
        purchase.issuerCik,
        purchase.issuerName,
        purchase.ticker,
        purchase.ownerCik,
        purchase.ownerName,
        purchase.role,
        purchase.officerTitle,
        purchase.isDirector ? 1 : 0,
        purchase.isOfficer ? 1 : 0,
        purchase.isTenPercent ? 1 : 0,
        purchase.tradeDate,
        purchase.code,
        purchase.shares,
        purchase.price,
        purchase.acquiredDisposed,
        purchase.sharesAfter,
        purchase.plan10b5_1 ? 1 : 0,
        purchase.market,
        purchase.value,
        purchase.stakeChangePct,
        now,
        ownership,
      );
      inserted += Number(result.changes);
      if (!result.changes && (ownership || purchase.filed)) {
        fillMissingMetadata.run(ownership, purchase.filed, id, ownership, purchase.filed);
      }
    }
    return inserted;
  }

  filingDownloadOutcomes(jobId: string, day: string): FilingDownloadOutcome[] {
    return this.db.prepare(LIST_FILING_DOWNLOADS).all(jobId, day).map((row) => this.mapFilingDownload(row));
  }

  recordFilingDownload(
    jobId: string,
    day: string,
    accession: string,
    result: { purchases: readonly Purchase[] } | { error: string },
  ): FilingDownloadOutcome {
    return this.transaction(() => {
      const error = "error" in result ? result.error : null;
      const record = this.db.prepare(RECORD_FILING_DOWNLOAD).run(jobId, day, accession, error);
      if (!record.changes) {
        const saved = this.db.prepare(`${LIST_FILING_DOWNLOADS} AND accession = ?`)
          .get(jobId, day, accession) as Row;
        return this.mapFilingDownload(saved);
      }
      const purchases = "purchases" in result ? this.insertPurchaseRows(result.purchases) : 0;
      if (purchases) this.db.prepare(UPDATE_FILING_PURCHASES).run(purchases, jobId, day, accession);
      return { accession, error, purchases };
    });
  }

  private mapFilingDownload(row: Row): FilingDownloadOutcome {
    return {
      accession: String(row["accession"]),
      error: row["error"] === null ? null : String(row["error"]),
      purchases: Number(row["purchases"]),
    };
  }

  private mapPurchase(row: Row): Purchase {
    return {
      accession: String(row["accession"] ?? ""),
      filed: String(row["filed"] ?? ""),
      issuerCik: String(row["issuer_cik"] ?? ""),
      issuerName: String(row["issuer_name"] ?? ""),
      ticker: String(row["ticker"] ?? ""),
      ownerCik: String(row["owner_cik"] ?? ""),
      ownerName: String(row["owner_name"] ?? ""),
      role: String(row["role"] ?? ""),
      officerTitle: String(row["officer_title"] ?? ""),
      isDirector: Number(row["is_director"] ?? 0) === 1,
      isOfficer: Number(row["is_officer"] ?? 0) === 1,
      isTenPercent: Number(row["is_ten_percent"] ?? 0) === 1,
      tradeDate: String(row["trade_date"] ?? ""),
      code: String(row["code"] ?? ""),
      shares: Number(row["shares"] ?? 0),
      price: Number(row["price"] ?? 0),
      acquiredDisposed: String(row["acquired_disposed"] ?? ""),
      sharesAfter: Number(row["shares_after"] ?? 0),
      ...(typeof row["ownership_json"] === "string" ? {
        ownership: JSON.parse(row["ownership_json"]) as NonNullable<Purchase["ownership"]>,
      } : {}),
      plan10b5_1: Number(row["plan_10b5_1"] ?? 0) === 1,
      market: String(row["market"] ?? "US"),
      value: Number(row["value"] ?? 0),
      stakeChangePct:
        row["stake_change_pct"] === null || row["stake_change_pct"] === undefined
          ? null
          : Number(row["stake_change_pct"]),
    };
  }

  purchasesFiledOn(day: string): Purchase[] {
    const rows = this.db
      .prepare("SELECT * FROM purchases WHERE filed = ? ORDER BY accession, trade_date, id")
      .all(day);
    return asRows<Row>(rows).map((row) => this.mapPurchase(row));
  }

  allPurchasesForIssuer(issuerCik: string): Purchase[] {
    const rows = this.db
      .prepare("SELECT * FROM purchases WHERE issuer_cik = ? ORDER BY trade_date ASC, accession ASC")
      .all(issuerCik);
    return asRows<Row>(rows).map((row) => this.mapPurchase(row));
  }

  purchasesForOwner(ownerCik: string, issuerCik: string): Purchase[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM purchases WHERE owner_cik = ? AND issuer_cik = ? ORDER BY trade_date ASC",
      )
      .all(ownerCik, issuerCik);
    return asRows<Row>(rows).map((row) => this.mapPurchase(row));
  }

  recentPurchases(limit = 20): Purchase[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM purchases ORDER BY trade_date DESC, filed DESC, created_at DESC LIMIT ?",
      )
      .all(limit);
    return asRows<Row>(rows).map((row) => this.mapPurchase(row));
  }

  searchPurchases(query: string, limit = 100): Purchase[] {
    const term = query.trim();
    if (!term) return this.recentPurchases(limit);
    const pattern = likePattern(term);
    const rows = this.db
      .prepare(`
        SELECT * FROM purchases
        WHERE ticker LIKE ? ESCAPE '!'
           OR issuer_name LIKE ? ESCAPE '!'
           OR owner_name LIKE ? ESCAPE '!'
           OR role LIKE ? ESCAPE '!'
           OR officer_title LIKE ? ESCAPE '!'
           OR accession LIKE ? ESCAPE '!'
        ORDER BY trade_date DESC, filed DESC, created_at DESC
        LIMIT ?
      `)
      .all(pattern, pattern, pattern, pattern, pattern, pattern, limit);
    return asRows<Row>(rows).map((row) => this.mapPurchase(row));
  }

  // ------------------------------------------------------------------ signals

  insertSignal(
    event: SignalEvent,
    synthetic = false,
    status: "alert" | "watchlist" = "alert",
  ): boolean {
    const result = this.db
      .prepare(`
        INSERT OR IGNORE INTO signals (
          event_id, kind, ticker, issuer_cik, issuer_name, window_days, insider_count,
          total_value, score, priority, title, summary, generated_at, payload, synthetic,
          status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.event_id,
        event.kind,
        event.ticker,
        event.issuer_cik,
        event.issuer_name,
        event.window_days,
        event.insider_count,
        event.total_value,
        event.score,
        event.priority,
        event.title,
        event.summary,
        event.generated_at,
        JSON.stringify({ ...event, status }),
        synthetic ? 1 : 0,
        status,
        new Date().toISOString(),
      );
    return Number(result.changes) > 0;
  }

  updateSignalPayload(event: SignalEvent): void {
    this.db
      .prepare("UPDATE signals SET payload = ?, summary = ?, score = ?, priority = ? WHERE event_id = ?")
      .run(
        JSON.stringify(event),
        event.summary,
        event.score,
        event.priority,
        event.event_id,
      );
  }

  private deliveredEventIds(): Set<string> {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT event_id FROM deliveries WHERE channel = 'telegram' AND status IN ('sent', 'mock')",
      )
      .all();
    return new Set(asRows<Row>(rows).map((row) => String(row["event_id"])));
  }

  private mapSignal(row: Row, delivered: Set<string>): SignalEvent {
    const event = JSON.parse(String(row["payload"])) as SignalEvent;
    const status = String(row["status"] ?? "alert");
    event.priority = normalizePriority(String(event.priority ?? ""));
    event.status = status === "watchlist" ? "watchlist" : "alert";
    event.delivered = delivered.has(event.event_id);
    return event;
  }

  listSignals(limit = 50, filters: SignalFilters = {}): SignalEvent[] {
    const { where, direction, params } = signalListSearch(filters, "sqlite");
    const rows = this.db
      .prepare(`SELECT payload, status FROM signals ${where} ORDER BY generated_at ${direction}, event_id LIMIT ?`)
      .all(...params, limit);
    const delivered = this.deliveredEventIds();
    return asRows<Row>(rows).map((row) => this.mapSignal(row, delivered));
  }

  getSignal(eventId: string): SignalEvent | null {
    const row = this.db
      .prepare("SELECT payload, status FROM signals WHERE event_id = ?")
      .get(eventId);
    if (!row) return null;
    return this.mapSignal(row as Row, this.deliveredEventIds());
  }

  signalCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM signals").get() as Row;
    return Number(row["count"] ?? 0);
  }

  signalsNeedingEval(limit = 25, filedBefore?: string): SignalEvent[] {
    const rows = this.db
      .prepare(`
        WITH signal_filings AS (
          SELECT event_id, payload, generated_at, eval_checked_at, synthetic,
            CASE WHEN json_extract(payload, '$.sec_url') LIKE '%/__________-__-______.txt'
              THEN substr(json_extract(payload, '$.sec_url'), -24, 20)
              ELSE json_extract(payload, '$.accession') END AS trigger_accession
          FROM signals
          WHERE status IN ('alert', 'watchlist') AND UPPER(TRIM(ticker)) NOT IN ('', 'N/A')
        ), signals_with_dates AS (
          SELECT s.*, COALESCE(NULLIF(json_extract(s.payload, '$.filing_date'), ''),
              NULLIF(f.filed, ''),
              (SELECT MAX(NULLIF(p.filed, '')) FROM purchases p WHERE p.accession = s.trigger_accession)
            ) AS filing_date
          FROM signal_filings s
          LEFT JOIN seen_filings f ON f.accession = s.trigger_accession
        )
        SELECT s.payload, s.filing_date FROM signals_with_dates s
        WHERE (? IS NULL OR (s.synthetic = 0 AND s.filing_date < ?))
          AND (SELECT COUNT(*) FROM evals e WHERE e.event_id = s.event_id AND e.source = ?
            AND e.horizon IN (${EVAL_HORIZONS_SQL})
            AND (e.source = 'synthetic' OR e.filing_date = s.filing_date)) < ${HORIZONS.length}
        ORDER BY s.eval_checked_at ASC NULLS FIRST, COALESCE(s.filing_date, s.generated_at), s.event_id
        LIMIT ?
      `)
      .all(filedBefore ?? null, filedBefore ?? null, filedBefore ? "yahoo" : "synthetic", limit);
    return asRows<Row>(rows).map((row) => {
      const event = JSON.parse(String(row["payload"])) as SignalEvent;
      if (row["filing_date"]) event.filing_date = String(row["filing_date"]);
      return event;
    });
  }

  markSignalEvalChecked(eventId: string, checkedAt: string): void {
    this.db.prepare("UPDATE signals SET eval_checked_at = ? WHERE event_id = ?").run(checkedAt, eventId);
  }

  // --------------------------------------------------------------- seen files

  markSeenFilings(
    filings: ReadonlyArray<{ accession: string; formType?: string; filed?: string }>,
  ): number {
    if (filings.length === 0) return 0;
    const statement = this.db.prepare(
      "INSERT OR IGNORE INTO seen_filings (accession, form_type, filed, processed_at) VALUES (?, ?, ?, ?)",
    );
    const now = new Date().toISOString();
    return this.transaction(() => {
      let inserted = 0;
      for (const filing of filings) {
        if (!filing.accession) continue;
        const result = statement.run(filing.accession, filing.formType ?? "4", filing.filed ?? "", now);
        inserted += Number(result.changes);
      }
      return inserted;
    });
  }

  hasSeenFiling(accession: string): boolean {
    const row = this.db.prepare("SELECT 1 AS seen FROM seen_filings WHERE accession = ?").get(accession);
    return Boolean(row);
  }

  // --------------------------------------------------------------- deliveries

  recordDelivery(input: DeliveryInput): void {
    this.db
      .prepare(`
        INSERT INTO deliveries (
          event_id, channel, chunk_index, status, message_id, attempts, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT (event_id, channel, chunk_index) DO UPDATE SET
          status = excluded.status,
          message_id = COALESCE(excluded.message_id, deliveries.message_id),
          attempts = deliveries.attempts + 1,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `)
      .run(
        input.eventId,
        input.channel,
        input.chunkIndex,
        input.status,
        input.messageId ?? null,
        input.error ?? null,
        new Date().toISOString(),
      );
  }

  deliveredChunks(eventId: string, channel = "telegram"): number[] {
    const rows = this.db
      .prepare(
        "SELECT chunk_index FROM deliveries WHERE event_id = ? AND channel = ? AND status IN ('sent', 'mock') ORDER BY chunk_index",
      )
      .all(eventId, channel);
    return asRows<Row>(rows).map((row) => Number(row["chunk_index"]));
  }

  deliveryRows(limit = 200): DeliveryRow[] {
    const rows = this.db
      .prepare("SELECT * FROM deliveries ORDER BY updated_at DESC LIMIT ?")
      .all(limit);
    return asRows<Row>(rows).map((row) => this.mapDelivery(row));
  }

  deliveriesForEvents(eventIds: readonly string[]): DeliveryRow[] {
    if (!eventIds.length) return [];
    const placeholders = eventIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM deliveries WHERE event_id IN (${placeholders}) ORDER BY updated_at DESC`)
      .all(...eventIds);
    return asRows<Row>(rows).map((row) => this.mapDelivery(row));
  }

  private mapDelivery(row: Row): DeliveryRow {
    return {
      eventId: String(row["event_id"]),
      channel: String(row["channel"]),
      chunkIndex: Number(row["chunk_index"]),
      status: String(row["status"]) as DeliveryRow["status"],
      messageId: row["message_id"] === null ? null : String(row["message_id"]),
      attempts: Number(row["attempts"] ?? 0),
      lastError: row["last_error"] === null ? null : String(row["last_error"]),
      updatedAt: String(row["updated_at"] ?? ""),
    };
  }

  // -------------------------------------------------------------------- evals

  upsertEvals(rows: readonly EvalRow[]): number {
    if (rows.length === 0) return 0;
    const statement = this.db.prepare(`
      INSERT INTO evals (
        event_id, ticker, horizon, entry_date, entry_price, return_pct, spy_return_pct,
        excess_pct, source, evaluated_at, filing_date
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id, horizon) DO UPDATE SET
        ticker = excluded.ticker,
        entry_date = excluded.entry_date,
        entry_price = excluded.entry_price,
        return_pct = excluded.return_pct,
        spy_return_pct = excluded.spy_return_pct,
        excess_pct = excluded.excess_pct,
        source = excluded.source,
        evaluated_at = excluded.evaluated_at,
        filing_date = excluded.filing_date
    `);
    return this.transaction(() => {
      let written = 0;
      for (const row of rows) {
        statement.run(
          row.eventId,
          row.ticker,
          row.horizon,
          row.entryDate,
          row.entryPrice,
          row.returnPct,
          row.spyReturnPct,
          row.excessPct,
          row.source,
          row.evaluatedAt,
          row.filingDate ?? null,
        );
        written += 1;
      }
      return written;
    });
  }

  evalsForEvent(eventId: string): EvalRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM evals WHERE event_id = ? AND horizon IN (${EVAL_HORIZONS_SQL})
        AND (source <> 'yahoo' OR filing_date IS NOT NULL) ORDER BY horizon ASC`)
      .all(eventId);
    return asRows<Row>(rows).map(this.mapEval);
  }

  recentEvals(limit: number, { horizon, offset = 0, cohort }: EvalFilters = {}): EvalResult[] {
    const rows = this.db.prepare(
      `SELECT e.*, s.status AS signal_status FROM evals e LEFT JOIN signals s ON s.event_id = e.event_id
        WHERE e.horizon IN (${EVAL_HORIZONS_SQL}) AND (? IS NULL OR e.horizon = ?)
        AND (? IS NULL OR s.status = ?) AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
        ORDER BY e.evaluated_at DESC, e.event_id ASC, e.horizon ASC LIMIT ? OFFSET ?`,
    ).all(horizon ?? null, horizon ?? null, cohort ?? null, cohort ?? null, limit, offset);
    return asRows<Row>(rows).map((row) => {
      const status = row["signal_status"];
      return { ...this.mapEval(row), status: status === "alert" || status === "watchlist" ? status : null };
    });
  }

  evaluationSummary(horizon: Horizon, cohort?: EvalCohort): EvalSummary {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total, COUNT(e.excess_pct) AS comparable,
        AVG(e.return_pct) AS avg_return, AVG(e.excess_pct) AS avg_excess
      FROM evals e LEFT JOIN signals s ON s.event_id = e.event_id
      WHERE e.horizon = ? AND (? IS NULL OR s.status = ?)
        AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
    `).get(horizon, cohort ?? null, cohort ?? null) as Row;
    return {
      total: Number(row["total"]),
      comparable: Number(row["comparable"]),
      avgReturn: row["avg_return"] === null ? null : Number(row["avg_return"]),
      avgExcess: row["avg_excess"] === null ? null : Number(row["avg_excess"]),
    };
  }

  private mapEval(row: Row): EvalRow {
    return {
      ...(row["filing_date"] ? { filingDate: String(row["filing_date"]) } : {}),
      eventId: String(row["event_id"]),
      ticker: String(row["ticker"]),
      horizon: Number(row["horizon"]),
      entryDate: String(row["entry_date"]),
      entryPrice: Number(row["entry_price"]),
      returnPct: row["return_pct"] === null ? null : Number(row["return_pct"]),
      spyReturnPct: row["spy_return_pct"] === null ? null : Number(row["spy_return_pct"]),
      excessPct: row["excess_pct"] === null ? null : Number(row["excess_pct"]),
      source: String(row["source"]) as "yahoo" | "synthetic",
      evaluatedAt: String(row["evaluated_at"]),
    };
  }

  // ---------------------------------------------------------- correlation state

  getState(key: string): CorrelationState | null {
    const row = this.db
      .prepare("SELECT * FROM correlation_state WHERE state_key = ?")
      .get(key) as Row | undefined;
    if (!row) return null;
    return {
      key: String(row["state_key"]),
      lastCount: Number(row["last_count"]),
      lastTotal: Number(row["last_total"]),
      lastEventId: String(row["last_event_id"]),
      expiresAt: String(row["expires_at"]),
    };
  }

  upsertState(input: {
    key: string;
    issuerKey: string;
    lastCount: number;
    lastTotal: number;
    lastEventId: string;
    expiresAt: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO correlation_state (
          state_key, issuer_key, last_count, last_total, last_event_id,
          last_published_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (state_key) DO UPDATE SET
          last_count = excluded.last_count,
          last_total = excluded.last_total,
          last_event_id = excluded.last_event_id,
          last_published_at = excluded.last_published_at,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at
      `)
      .run(
        input.key,
        input.issuerKey,
        input.lastCount,
        input.lastTotal,
        input.lastEventId,
        now,
        input.expiresAt,
        now,
      );
  }

  getAppState(key: string): string | null {
    const row = this.db
      .prepare("SELECT payload FROM app_state WHERE state_key = ?")
      .get(key) as Row | undefined;
    return row ? String(row["payload"]) : null;
  }

  setAppState(key: string, payload: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO app_state (state_key, payload, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT (state_key) DO UPDATE SET
          payload = excluded.payload,
          updated_at = excluded.updated_at
      `)
      .run(key, payload, now);
  }

  // --------------------------------------------------------------- candidates

  private mapCandidate(row: Row): CandidateRow {
    const event = JSON.parse(String(row["payload"])) as SignalEvent;
    event.priority = normalizePriority(String(event.priority ?? ""));
    let codes: ReasonCode[] = [];
    try {
      const parsed = JSON.parse(String(row["reason_codes"] ?? "[]")) as unknown;
      if (Array.isArray(parsed)) {
        codes = parsed.filter((code): code is ReasonCode =>
          (REASON_CODES as readonly string[]).includes(String(code)),
        );
      }
    } catch {
      codes = [];
    }
    return {
      eventId: String(row["event_id"]),
      event,
      baseScore: Number(row["base_score"] ?? 0),
      weightedScore: Number(row["weighted_score"] ?? 0),
      reasonCodes: codes,
      accession: String(row["accession"] ?? ""),
      tradeDate: String(row["trade_date"] ?? "") || latestTradeDate(event),
      filed: String(row["filed"] ?? ""),
      createdAt: String(row["created_at"] ?? ""),
      status: String(row["status"] ?? "pending") as CandidateStatus,
      updatedAt: String(row["updated_at"] ?? ""),
    };
  }

  insertCandidate(input: {
    event: SignalEvent;
    baseScore: number;
    weightedScore: number;
    reasonCodes: readonly ReasonCode[];
    accession?: string;
    tradeDate?: string;
    filed?: string;
    status?: CandidateStatus;
  }): boolean {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`
        INSERT OR IGNORE INTO candidates (
          event_id, payload, base_score, weighted_score, reason_codes, accession,
          trade_date, filed, created_at, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.event.event_id,
        JSON.stringify(input.event),
        Math.round(input.baseScore),
        Math.round(input.weightedScore),
        JSON.stringify(input.reasonCodes),
        input.accession ?? input.event.accession,
        input.tradeDate ?? latestTradeDate(input.event),
        input.filed ?? "",
        now,
        input.status ?? "pending",
        now,
      );
    return Number(result.changes) > 0;
  }

  getCandidate(eventId: string): CandidateRow | null {
    const row = this.db.prepare("SELECT * FROM candidates WHERE event_id = ?").get(eventId);
    return row ? this.mapCandidate(row as Row) : null;
  }

  /**
   * Admin listing: newest filing first. Rows ingested before the filing date
   * was stored fall back to their creation day, so they stay in the same order
   * instead of piling up at the bottom.
   */
  listCandidates(status?: CandidateStatus, limit = 100, query = ""): CandidateRow[] {
    const order =
      "COALESCE(NULLIF(filed, ''), substr(created_at, 1, 10)) DESC, " +
      "trade_date DESC, created_at DESC, event_id DESC";
    const { clauses, params } = signalTextSearch(query, "candidates", "sqlite");
    if (status) {
      clauses.unshift("status = ?");
      params.unshift(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM candidates ${where} ORDER BY ${order} LIMIT ?`)
      .all(...params, limit);
    return asRows<Row>(rows).map((row) => this.mapCandidate(row));
  }

  /** Triage queue: highest weighted score first, independent of the admin order. */
  pendingCandidates(limit = 20, filed?: string): CandidateRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM candidates WHERE status = 'pending' " + (filed ? "AND filed = ? " : "") +
          "ORDER BY weighted_score DESC, created_at ASC, event_id ASC LIMIT ?",
      )
      .all(...(filed ? [filed, limit] : [limit]));
    return asRows<Row>(rows).map((row) => this.mapCandidate(row));
  }

  updateCandidateStatus(eventId: string, status: CandidateStatus): void {
    this.db
      .prepare("UPDATE candidates SET status = ?, updated_at = ? WHERE event_id = ?")
      .run(status, new Date().toISOString(), eventId);
  }

  /**
   * A hard crash between triage selection and the final decision leaves a
   * candidate in `selected`. There is no concurrent pipeline, so any selected
   * row found at the start of a triage cycle belongs to an interrupted run.
   */
  requeueSelectedCandidates(filed?: string): number {
    const result = this.db
      .prepare("UPDATE candidates SET status = 'pending', updated_at = ? WHERE status = 'selected'" +
        (filed ? " AND filed = ?" : ""))
      .run(new Date().toISOString(), ...(filed ? [filed] : []));
    return Number(result.changes);
  }

  updateCandidateWeightedScore(eventId: string, weightedScore: number): void {
    this.db
      .prepare("UPDATE candidates SET weighted_score = ?, updated_at = ? WHERE event_id = ?")
      .run(Math.round(weightedScore), new Date().toISOString(), eventId);
  }

  reasonCodesForEvent(eventId: string): ReasonCode[] {
    const candidate = this.getCandidate(eventId);
    if (candidate) return candidate.reasonCodes;
    const signal = this.getSignal(eventId);
    return signal?.reason_codes ?? [];
  }

  // --------------------------------------------------------------- news items

  insertNewsItems(
    eventId: string,
    items: ReadonlyArray<{
      title: string;
      url: string;
      source: string;
      publishedAt: string;
      relevance: number;
      reason: string;
    }>,
  ): number {
    if (items.length === 0) return 0;
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO news_items (
        event_id, title, url, source, published_at, relevance, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    return this.transaction(() => {
      let inserted = 0;
      for (const item of items) {
        const result = statement.run(
          eventId,
          item.title,
          item.url,
          item.source,
          item.publishedAt,
          Math.round(item.relevance),
          item.reason,
          now,
        );
        inserted += Number(result.changes);
      }
      return inserted;
    });
  }

  newsForEvent(eventId: string): NewsRow[] {
    const rows = this.db
      .prepare("SELECT * FROM news_items WHERE event_id = ? ORDER BY relevance DESC, created_at ASC")
      .all(eventId);
    return asRows<Row>(rows).map((row) => ({
      eventId: String(row["event_id"]),
      title: String(row["title"]),
      url: String(row["url"]),
      source: String(row["source"]),
      publishedAt: String(row["published_at"]),
      relevance: Number(row["relevance"] ?? 0),
      reason: String(row["reason"] ?? ""),
      createdAt: String(row["created_at"] ?? ""),
    }));
  }

  // ---------------------------------------------------------- agent decisions

  insertDecision(input: AgentDecisionInput): string {
    const decisionId = randomUUID();
    this.db
      .prepare(`
        INSERT INTO agent_decisions (
          decision_id, event_id, stage, action, priority, confidence, rationale,
          model, prompt_version, fallback, input_summary, output, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        decisionId,
        input.eventId,
        input.stage,
        input.action,
        input.priority,
        Math.round(input.confidence),
        input.rationale,
        input.model,
        input.promptVersion,
        input.fallback ? 1 : 0,
        JSON.stringify(input.inputSummary),
        JSON.stringify(input.output),
        new Date().toISOString(),
      );
    return decisionId;
  }

  listDecisions(
    limit = 50,
    filters: { action?: string; stage?: string } = {},
  ): AgentDecisionRow[] {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filters.action) {
      clauses.push("action = ?");
      params.push(filters.action);
    }
    if (filters.stage) {
      clauses.push("stage = ?");
      params.push(filters.stage);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM agent_decisions ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params);
    return asRows<Row>(rows).map((row) => {
      let inputSummary: Record<string, unknown> = {};
      let output: Record<string, unknown> = {};
      try {
        inputSummary = JSON.parse(String(row["input_summary"] ?? "{}")) as Record<string, unknown>;
      } catch {
        inputSummary = {};
      }
      try {
        output = JSON.parse(String(row["output"] ?? "{}")) as Record<string, unknown>;
      } catch {
        output = {};
      }
      return {
        decisionId: String(row["decision_id"]),
        eventId: String(row["event_id"]),
        stage: String(row["stage"]) as AgentDecisionInput["stage"],
        action: String(row["action"]),
        priority: normalizePriority(String(row["priority"])),
        confidence: Number(row["confidence"] ?? 0),
        rationale: String(row["rationale"] ?? ""),
        model: String(row["model"] ?? ""),
        promptVersion: String(row["prompt_version"] ?? ""),
        fallback: Number(row["fallback"] ?? 0) === 1,
        inputSummary,
        output,
        createdAt: String(row["created_at"] ?? ""),
        ticker: String(inputSummary["ticker"] ?? ""),
        secUrl: String(inputSummary["sec_url"] ?? ""),
      };
    });
  }

  // ------------------------------------------------------------------ weights

  weightRows(): WeightRow[] {
    const rows = this.db.prepare("SELECT * FROM weights ORDER BY code ASC").all();
    return asRows<Row>(rows).map((row) => ({
      code: String(row["code"]),
      value: Number(row["value"] ?? 1),
      samples: Number(row["samples"] ?? 0),
      updatedAt: String(row["updated_at"] ?? ""),
    }));
  }

  weightMap(): Map<string, WeightRow> {
    return new Map(this.weightRows().map((row) => [row.code, row]));
  }

  unappliedEvals(horizon: number): EvalRow[] {
    const rows = this.db
      .prepare(`
        SELECT e.* FROM evals e
        JOIN signals s ON s.event_id = e.event_id
        WHERE e.horizon = ?
          AND e.excess_pct IS NOT NULL AND e.horizon IN (${EVAL_HORIZONS_SQL})
          AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
          AND s.status IN ('alert', 'watchlist')
          AND NOT EXISTS (
            SELECT 1 FROM feedback_applied f
            WHERE f.event_id = e.event_id AND f.horizon = e.horizon
          )
        ORDER BY e.evaluated_at ASC
      `)
      .all(horizon);
    return asRows<Row>(rows).map(this.mapEval);
  }

  feedbackApplied(eventId: string, horizon: number): boolean {
    const row = this.db
      .prepare("SELECT 1 AS applied FROM feedback_applied WHERE event_id = ? AND horizon = ?")
      .get(eventId, horizon);
    return Boolean(row);
  }

  /** Mark a pair as applied without changing weights (used by the demo). */
  markFeedbackApplied(eventId: string, horizon: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO feedback_applied (event_id, horizon, applied_at) VALUES (?, ?, ?)")
      .run(eventId, horizon, new Date().toISOString());
  }

  /**
   * Apply one evaluation to every reason code of an event, atomically.
   * `feedback_applied` makes this idempotent: a second call for the same
   * (event_id, horizon) pair changes nothing.
   */
  applyFeedbackForEvent(input: {
    eventId: string;
    horizon: number;
    excessPct: number;
    codes: readonly ReasonCode[];
    learningRate: number;
    min: number;
    max: number;
  }): FeedbackApplication {
    return this.transaction(() => {
      const already = this.db
        .prepare("SELECT 1 AS applied FROM feedback_applied WHERE event_id = ? AND horizon = ?")
        .get(input.eventId, input.horizon);
      if (already) return { applied: false, changes: [] };

      const now = new Date().toISOString();
      const changes: WeightChange[] = [];
      const deltaUnit = Math.max(-1, Math.min(1, input.excessPct * 10));
      const delta = deltaUnit * input.learningRate;

      for (const code of input.codes) {
        this.db
          .prepare("INSERT OR IGNORE INTO weights (code, value, samples, updated_at) VALUES (?, 1.0, 0, ?)")
          .run(code, now);
        const row = this.db.prepare("SELECT * FROM weights WHERE code = ?").get(code) as Row;
        const oldValue = Number(row["value"] ?? 1);
        const samples = Number(row["samples"] ?? 0) + 1;
        const newValue = Math.round(
          Math.max(input.min, Math.min(input.max, oldValue + delta)) * 1_000_000,
        ) / 1_000_000;
        this.db
          .prepare("UPDATE weights SET value = ?, samples = ?, updated_at = ? WHERE code = ?")
          .run(newValue, samples, now, code);
        this.db
          .prepare(`
            INSERT INTO weight_history (
              code, old_value, new_value, event_id, horizon, excess_pct, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(code, oldValue, newValue, input.eventId, input.horizon, input.excessPct, now);
        changes.push({ code, oldValue, newValue, samples });
      }

      this.db
        .prepare("INSERT INTO feedback_applied (event_id, horizon, applied_at) VALUES (?, ?, ?)")
        .run(input.eventId, input.horizon, now);
      return { applied: true, changes };
    });
  }

  forgetSeenFilings(accessions: readonly string[]): number {
    const unique = [...new Set(accessions.filter(Boolean))];
    if (unique.length === 0) return 0;
    return this.transaction(() => {
      let removed = 0;
      for (let offset = 0; offset < unique.length; offset += 500) {
        const batch = unique.slice(offset, offset + 500);
        const placeholders = batch.map(() => "?").join(", ");
        const result = this.db
          .prepare(`DELETE FROM seen_filings WHERE accession IN (${placeholders})`)
          .run(...batch);
        removed += Number(result.changes);
      }
      return removed;
    });
  }

  // -------------------------------------------------------------------- stats

  adminCounts(): AdminCounts {
    const candidates = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM candidates GROUP BY status")
      .all();
    const decisions = this.db
      .prepare("SELECT stage, action, COUNT(*) AS count FROM agent_decisions GROUP BY stage, action")
      .all();
    const deliveries = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM deliveries GROUP BY status")
      .all();
    const signals = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM signals GROUP BY status")
      .all();
    const purchases = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last_7d,
          MAX(trade_date) AS last_trade_date
        FROM purchases
      `)
      .get(new Date(Date.now() - 7 * 86_400_000).toISOString()) as Row;
    const lastCandidate = this.db
      .prepare("SELECT MAX(created_at) AS last_at FROM candidates")
      .get() as Row;
    const lastDecision = this.db
      .prepare("SELECT MAX(created_at) AS last_at FROM agent_decisions")
      .get() as Row;

    const countMap = (rows: unknown, key: string[]): Record<string, number> => {
      const map: Record<string, number> = {};
      for (const row of asRows<Row>(rows)) {
        const name = key.map((part) => String(row[part] ?? "")).join(":");
        map[name] = Number(row["count"] ?? 0);
      }
      return map;
    };

    return {
      candidates: countMap(candidates, ["status"]),
      decisions: countMap(decisions, ["stage", "action"]),
      deliveries: countMap(deliveries, ["status"]),
      signals: countMap(signals, ["status"]),
      purchases: Number(purchases["total"] ?? 0),
      purchasesLast7d: Number(purchases["last_7d"] ?? 0),
      lastPurchaseTradeDate:
        purchases["last_trade_date"] === null ? null : String(purchases["last_trade_date"]),
      lastCandidateAt:
        lastCandidate["last_at"] === null ? null : String(lastCandidate["last_at"]),
      lastDecisionAt:
        lastDecision["last_at"] === null ? null : String(lastDecision["last_at"]),
    };
  }

  storageBytes(): number {
    const row = this.db
      .prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()")
      .get() as Row;
    return Number(row["bytes"]);
  }

  stats(): DbStats {
    const row = this.db
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM signals) AS signals,
          (SELECT COUNT(*) FROM purchases) AS purchases,
          (SELECT COUNT(*) FROM seen_filings) AS seen_filings,
          (SELECT COUNT(DISTINCT event_id) FROM deliveries WHERE status IN ('sent', 'mock')) AS delivered_signals,
          (SELECT COUNT(*) FROM evals WHERE horizon IN (${EVAL_HORIZONS_SQL})
            AND (source <> 'yahoo' OR filing_date IS NOT NULL)) AS evals,
          (SELECT COUNT(*) FROM candidates) AS candidates,
          (SELECT COUNT(*) FROM candidates WHERE status = 'pending') AS pending_candidates,
          (SELECT COUNT(*) FROM agent_decisions) AS decisions,
          (SELECT MAX(generated_at) FROM signals) AS last_signal_at
      `)
      .get() as Row;
    return {
      signals: Number(row["signals"] ?? 0),
      purchases: Number(row["purchases"] ?? 0),
      seenFilings: Number(row["seen_filings"] ?? 0),
      deliveredSignals: Number(row["delivered_signals"] ?? 0),
      evals: Number(row["evals"] ?? 0),
      candidates: Number(row["candidates"] ?? 0),
      pendingCandidates: Number(row["pending_candidates"] ?? 0),
      decisions: Number(row["decisions"] ?? 0),
      lastSignalAt: row["last_signal_at"] === null ? null : String(row["last_signal_at"]),
    };
  }
}
