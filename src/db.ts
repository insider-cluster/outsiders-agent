/**
 * SQLite persistence using Node 24's built in node:sqlite.
 *
 * Tables:
 * - purchases: normalized Form 4 rows, needed for window queries;
 * - signals: published signal payloads, one row per deterministic event id;
 * - seen_filings: accession-level ingestion dedup;
 * - deliveries: per-chunk Telegram delivery state, so retries resume;
 * - evals: 1/5/20/60 trading day returns;
 * - correlation_state: cluster/single dedup with expiry.
 *
 * The schema is idempotent and created on open. Tests use :memory:.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CorrelationState, Purchase, SignalEvent } from "./rules/types.ts";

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

export interface DbStats {
  signals: number;
  purchases: number;
  seenFilings: number;
  deliveredSignals: number;
  evals: number;
  lastSignalAt: string | null;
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
  entry_date TEXT NOT NULL,
  entry_price REAL NOT NULL,
  return_pct REAL,
  spy_return_pct REAL,
  excess_pct REAL,
  source TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  PRIMARY KEY (event_id, horizon)
);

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
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO purchases (
        id, accession, filed, issuer_cik, issuer_name, ticker, owner_cik, owner_name,
        role, officer_title, is_director, is_officer, is_ten_percent, trade_date,
        code, shares, price, acquired_disposed, shares_after, plan_10b5_1, market,
        value, stake_change_pct, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    return this.transaction(() => {
      let inserted = 0;
      for (const purchase of purchases) {
        const result = statement.run(
          purchaseId(purchase),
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
        );
        inserted += Number(result.changes);
      }
      return inserted;
    });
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
      plan10b5_1: Number(row["plan_10b5_1"] ?? 0) === 1,
      market: String(row["market"] ?? "US"),
      value: Number(row["value"] ?? 0),
      stakeChangePct:
        row["stake_change_pct"] === null || row["stake_change_pct"] === undefined
          ? null
          : Number(row["stake_change_pct"]),
    };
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

  // ------------------------------------------------------------------ signals

  insertSignal(event: SignalEvent, synthetic = false): boolean {
    const result = this.db
      .prepare(`
        INSERT OR IGNORE INTO signals (
          event_id, kind, ticker, issuer_cik, issuer_name, window_days, insider_count,
          total_value, score, priority, title, summary, generated_at, payload, synthetic, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        JSON.stringify(event),
        synthetic ? 1 : 0,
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
    event.delivered = delivered.has(event.event_id);
    return event;
  }

  listSignals(limit = 50, filters: { ticker?: string; kind?: string } = {}): SignalEvent[] {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filters.ticker) {
      clauses.push("UPPER(ticker) = UPPER(?)");
      params.push(filters.ticker);
    }
    if (filters.kind) {
      clauses.push("kind = ?");
      params.push(filters.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT payload FROM signals ${where} ORDER BY generated_at DESC LIMIT ?`)
      .all(...params);
    const delivered = this.deliveredEventIds();
    return asRows<Row>(rows).map((row) => this.mapSignal(row, delivered));
  }

  getSignal(eventId: string): SignalEvent | null {
    const row = this.db.prepare("SELECT payload FROM signals WHERE event_id = ?").get(eventId);
    if (!row) return null;
    return this.mapSignal(row as Row, this.deliveredEventIds());
  }

  signalCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM signals").get() as Row;
    return Number(row["count"] ?? 0);
  }

  signalsNeedingEval(limit = 25): SignalEvent[] {
    const rows = this.db
      .prepare(`
        SELECT s.payload FROM signals s
        LEFT JOIN evals e ON e.event_id = s.event_id
        GROUP BY s.event_id
        HAVING COUNT(e.horizon) < 4
        ORDER BY s.generated_at ASC
        LIMIT ?
      `)
      .all(limit);
    return asRows<Row>(rows).map((row) => JSON.parse(String(row["payload"])) as SignalEvent);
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

  // -------------------------------------------------------------------- evals

  upsertEvals(rows: readonly EvalRow[]): number {
    if (rows.length === 0) return 0;
    const statement = this.db.prepare(`
      INSERT INTO evals (
        event_id, ticker, horizon, entry_date, entry_price, return_pct, spy_return_pct,
        excess_pct, source, evaluated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id, horizon) DO UPDATE SET
        ticker = excluded.ticker,
        entry_date = excluded.entry_date,
        entry_price = excluded.entry_price,
        return_pct = excluded.return_pct,
        spy_return_pct = excluded.spy_return_pct,
        excess_pct = excluded.excess_pct,
        source = excluded.source,
        evaluated_at = excluded.evaluated_at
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
        );
        written += 1;
      }
      return written;
    });
  }

  evalsForEvent(eventId: string): EvalRow[] {
    const rows = this.db
      .prepare("SELECT * FROM evals WHERE event_id = ? ORDER BY horizon ASC")
      .all(eventId);
    return asRows<Row>(rows).map((row) => ({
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
    }));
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

  // -------------------------------------------------------------------- stats

  stats(): DbStats {
    const row = this.db
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM signals) AS signals,
          (SELECT COUNT(*) FROM purchases) AS purchases,
          (SELECT COUNT(*) FROM seen_filings) AS seen_filings,
          (SELECT COUNT(DISTINCT event_id) FROM deliveries WHERE status IN ('sent', 'mock')) AS delivered_signals,
          (SELECT COUNT(*) FROM evals) AS evals,
          (SELECT MAX(generated_at) FROM signals) AS last_signal_at
      `)
      .get() as Row;
    return {
      signals: Number(row["signals"] ?? 0),
      purchases: Number(row["purchases"] ?? 0),
      seenFilings: Number(row["seen_filings"] ?? 0),
      deliveredSignals: Number(row["delivered_signals"] ?? 0),
      evals: Number(row["evals"] ?? 0),
      lastSignalAt: row["last_signal_at"] === null ? null : String(row["last_signal_at"]),
    };
  }
}
