/**
 * Supabase Postgres backend.
 *
 * The application uses a dedicated schema and role. Tests and demos can open
 * isolated schemas without creating a second storage implementation.
 */

import { randomUUID } from "node:crypto";
import { Pool, type PoolClient, type QueryResultRow } from "pg";

import type {
  AdminCounts,
  AgentDecisionInput,
  AgentDecisionRow,
  CandidateFinalization,
  CandidateInput,
  CandidateRow,
  DbStats,
  DeliveryClaim,
  DeliveryInput,
  DeliveryRow,
  EvalRow,
  EvalResult,
  EvalSummary,
  FeedbackApplication,
  NewsRow,
  QueuedFiling,
  PendingFiling,
  WeightChange,
  WeightRow,
} from "./db-records.ts";
import type { AgentDb, EvalCohort, EvalFilters, EvaluationScope, FilingDownloadOutcome, PurchaseHistoryBounds, SignalFilters } from "./db-interface.ts";
import { purchaseStorageId } from "./db-purchase-id.ts";
import { likePattern, signalListSearch, signalTextSearch } from "./db-search.ts";
import {
  FILING_DOWNLOAD_SCHEMA, LIST_FILING_DOWNLOADS, RECORD_FILING_DOWNLOAD, UPDATE_FILING_PURCHASES,
} from "./edgar/download-sql.ts";
import type { Logger } from "./logger.ts";
import { latestTradeDate, normalizePriority, REASON_CODES } from "./rules/types.ts";
import type {
  CandidateStatus,
  CorrelationState,
  CorrelationUpdate,
  Purchase,
  ReasonCode,
  SignalEvent,
} from "./rules/types.ts";
import { HORIZONS, type Horizon } from "./eval/horizons.ts";

export const DEFAULT_DB_SCHEMA = "outsiders_agent";
const EVAL_HORIZONS_SQL = HORIZONS.join(", ");
type Row = QueryResultRow;
type SqlValue = string | number | bigint | null | Uint8Array;

function toPg(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function num(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

const PG_SCHEMA = `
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
  shares DOUBLE PRECISION NOT NULL,
  price DOUBLE PRECISION NOT NULL,
  acquired_disposed TEXT NOT NULL,
  shares_after DOUBLE PRECISION NOT NULL,
  ownership_json JSONB,
  plan_10b5_1 INTEGER NOT NULL,
  market TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL,
  stake_change_pct DOUBLE PRECISION,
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
  total_value DOUBLE PRECISION NOT NULL,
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
  entry_price DOUBLE PRECISION NOT NULL,
  return_pct DOUBLE PRECISION,
  spy_return_pct DOUBLE PRECISION,
  excess_pct DOUBLE PRECISION,
  source TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  PRIMARY KEY (event_id, horizon)
);
CREATE INDEX IF NOT EXISTS idx_evals_horizon_recent ON evals (horizon, evaluated_at DESC, event_id);

CREATE TABLE IF NOT EXISTS correlation_state (
  state_key TEXT PRIMARY KEY,
  issuer_key TEXT NOT NULL,
  last_count INTEGER NOT NULL,
  last_total DOUBLE PRECISION NOT NULL,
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
  value DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  samples INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weight_history (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  old_value DOUBLE PRECISION NOT NULL,
  new_value DOUBLE PRECISION NOT NULL,
  event_id TEXT NOT NULL,
  horizon INTEGER NOT NULL,
  excess_pct DOUBLE PRECISION NOT NULL,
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

const PUBLICATION_SCHEMA = `
  ALTER TABLE candidates ADD COLUMN IF NOT EXISTS correlation_update JSONB;
  CREATE TABLE IF NOT EXISTS delivery_outbox (
    event_id TEXT PRIMARY KEY REFERENCES signals(event_id),
    send BOOLEAN NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_token TEXT,
    lease_until TIMESTAMPTZ,
    last_error TEXT,
    completed_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_delivery_outbox_ready
    ON delivery_outbox (next_attempt_at) WHERE completed_at IS NULL;
`;

const LIVE_FILINGS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS live_filings (
    accession TEXT PRIMARY KEY,
    cik TEXT NOT NULL,
    filed TEXT NOT NULL,
    form TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error_code TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_live_filings_queue ON live_filings (next_attempt_at, filed, accession);
`;

class PgQueryable {
  private readonly client: Pool | PoolClient;

  constructor(client: Pool | PoolClient) {
    this.client = client;
  }

  async all<T extends Row>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
    const result = await this.client.query<T>(toPg(sql), [...params]);
    return result.rows;
  }

  async get<T extends Row>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T | undefined> {
    const rows = await this.all<T>(sql, params);
    return rows[0];
  }

  async run(sql: string, params: readonly SqlValue[] = []): Promise<number> {
    const result = await this.client.query(toPg(sql), [...params]);
    return result.rowCount ?? 0;
  }
}

export class PostgresDb implements AgentDb {
  private readonly pool: Pool;
  private readonly runner: PgQueryable;
  private readonly logger: Logger;
  private readonly schema: string;
  private readonly temporary: boolean;
  private closing?: Promise<void>;

  private constructor(connectionString: string, schema: string, logger: Logger, temporary: boolean, readOnly = false) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error("Invalid database schema name");
    this.logger = logger;
    this.schema = schema;
    this.temporary = temporary;
    const url = new URL(connectionString);
    url.searchParams.delete("options");
    this.pool = new Pool({
      connectionString: url.toString(),
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      application_name: "outsiders-agent",
      options: `-c search_path=${schema}${readOnly ? " -c default_transaction_read_only=on" : ""}`,
      ssl: true,
    });
    this.pool.on("error", (error) => {
      this.logger.warn("postgres pool error", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.pool.on("connect", (client) => {
      client.on("error", (error) => {
        this.logger.warn("postgres client error", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    this.runner = new PgQueryable(this.pool);
  }

  static async open(
    connectionString: string,
    logger: Logger,
    { schema = DEFAULT_DB_SCHEMA, createSchema = false, temporary = false } = {},
  ): Promise<PostgresDb> {
    const db = new PostgresDb(connectionString, schema, logger, temporary);
    let created = false;
    try {
      if (temporary) {
        await db.pool.query(`CREATE SCHEMA ${schema}`);
        created = true;
      } else if (createSchema) {
        await db.pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      }
      await db.migrate();
      await db.ensureDefaultWeights();
      logger.info("PostgreSQL ready", { backend: "postgres", schema });
      return db;
    } catch (error) {
      await (created ? db.close() : db.pool.end()).catch(() => undefined);
      throw error;
    }
  }

  static openTemporary(connectionString: string, logger: Logger): Promise<PostgresDb> {
    return this.open(connectionString, logger, {
      schema: `outsiders_temp_${randomUUID().replaceAll("-", "")}`,
      temporary: true,
    });
  }

  static async openReadOnly(connectionString: string, logger: Logger): Promise<PostgresDb> {
    const db = new PostgresDb(connectionString, DEFAULT_DB_SCHEMA, logger, false, true);
    if (await db.ping()) return db;
    await db.close();
    throw new Error("Could not connect to PostgreSQL for a read-only comparison");
  }

  private async migrate(): Promise<void> {
    await this.transaction(async (tx) => {
      await tx.run("SELECT pg_advisory_xact_lock(hashtext(current_schema()))");
      await tx.run("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
      if (!await tx.get("SELECT version FROM schema_migrations WHERE version = 1")) {
        await tx.run(PG_SCHEMA);
        await tx.run(FILING_DOWNLOAD_SCHEMA);
        await tx.run(`
          ALTER TABLE purchases ADD COLUMN IF NOT EXISTS ownership_json JSONB;
          ALTER TABLE signals ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'alert';
          ALTER TABLE signals ADD COLUMN IF NOT EXISTS eval_checked_at TEXT;
          ALTER TABLE candidates ADD COLUMN IF NOT EXISTS trade_date TEXT NOT NULL DEFAULT '';
          ALTER TABLE candidates ADD COLUMN IF NOT EXISTS filed TEXT NOT NULL DEFAULT '';
          CREATE INDEX IF NOT EXISTS idx_candidates_filed ON candidates (filed DESC, trade_date DESC);
          ALTER TABLE evals ADD COLUMN IF NOT EXISTS filing_date TEXT;
          INSERT INTO schema_migrations (version) VALUES (1);
        `);
      }
      if (!await tx.get("SELECT version FROM schema_migrations WHERE version = 2")) {
        await tx.run(PUBLICATION_SCHEMA);
        await tx.run("INSERT INTO schema_migrations (version) VALUES (2)");
      }
      if (!await tx.get("SELECT version FROM schema_migrations WHERE version = 3")) {
        await tx.run(LIVE_FILINGS_SCHEMA);
        await tx.run("INSERT INTO schema_migrations (version) VALUES (3)");
      }
      if (!await tx.get("SELECT version FROM schema_migrations WHERE version = 4")) {
        await tx.run("ALTER TABLE delivery_outbox ADD COLUMN IF NOT EXISTS chunks JSONB");
        await tx.run("INSERT INTO schema_migrations (version) VALUES (4)");
      }
      if (!await tx.get("SELECT version FROM schema_migrations WHERE version = 5")) {
        await tx.run(`
          ALTER TABLE candidates ADD COLUMN IF NOT EXISTS delivery_policy TEXT
            CHECK (delivery_policy IN ('send', 'skip'))
        `);
        await tx.run("INSERT INTO schema_migrations (version) VALUES (5)");
      }
      if (!await tx.get("SELECT version FROM schema_migrations WHERE version = 6")) {
        await tx.run(`
          ALTER TABLE live_filings ADD COLUMN IF NOT EXISTS downloaded_purchases JSONB
            CHECK (jsonb_typeof(downloaded_purchases) = 'array')
        `);
        await tx.run("INSERT INTO schema_migrations (version) VALUES (6)");
      }
    });
  }

  private async ensureDefaultWeights(): Promise<void> {
    const now = new Date().toISOString();
    for (const code of REASON_CODES) {
      await this.runner.run(
        "INSERT INTO weights (code, value, samples, updated_at) VALUES (?, 1.0, 0, ?) ON CONFLICT (code) DO NOTHING",
        [code, now],
      );
    }
  }

  private async transaction<T>(work: (tx: PgQueryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(new PgQueryable(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.runner.get("SELECT 1 AS ok");
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closing ??= (async () => {
      try {
        if (this.temporary) await this.pool.query(`DROP SCHEMA ${this.schema} CASCADE`);
      } finally {
        await this.pool.end();
      }
    })();
    await this.closing;
  }

  // ---------------------------------------------------------------- purchases

  async insertPurchases(purchases: readonly Purchase[]): Promise<number> {
    if (purchases.length === 0) return 0;
    return this.transaction((tx) => this.insertPurchaseRows(tx, purchases));
  }

  private async insertPurchaseRows(tx: PgQueryable, purchases: readonly Purchase[]): Promise<number> {
    const now = new Date().toISOString();
    let inserted = 0;
    for (const purchase of purchases) {
      const id = purchaseStorageId(purchase);
      const ownership = purchase.ownership ? JSON.stringify(purchase.ownership) : null;
      const changes = await tx.run(
        `
        INSERT INTO purchases (
          id, accession, filed, issuer_cik, issuer_name, ticker, owner_cik, owner_name,
          role, officer_title, is_director, is_officer, is_ten_percent, trade_date,
          code, shares, price, acquired_disposed, shares_after, plan_10b5_1, market,
          value, stake_change_pct, created_at, ownership_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO NOTHING
        `,
        [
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
        ],
      );
      inserted += changes;
      if (!changes && (ownership || purchase.filed)) {
        await tx.run(
          `UPDATE purchases SET ownership_json = COALESCE(ownership_json, ?),
           filed = COALESCE(NULLIF(filed, ''), ?)
           WHERE id = ? AND ((ownership_json IS NULL AND ?::jsonb IS NOT NULL) OR (filed = '' AND ? <> ''))`,
          [ownership, purchase.filed, id, ownership, purchase.filed],
        );
      }
    }
    return inserted;
  }

  async filingDownloadOutcomes(jobId: string, day: string): Promise<FilingDownloadOutcome[]> {
    const rows = await this.runner.all(LIST_FILING_DOWNLOADS, [jobId, day]);
    return rows.map(({ accession, error, purchases }) => ({
      accession: str(accession),
      error: error == null ? null : str(error),
      purchases: num(purchases),
    }));
  }

  async recordFilingDownload(
    jobId: string,
    day: string,
    accession: string,
    result: { purchases: readonly Purchase[] } | { error: string },
  ): Promise<FilingDownloadOutcome> {
    return this.transaction(async (tx) => {
      const error = "error" in result ? result.error : null;
      if (!await tx.run(RECORD_FILING_DOWNLOAD, [jobId, day, accession, error])) {
        const saved = await tx.get(`${LIST_FILING_DOWNLOADS} AND accession = ?`, [jobId, day, accession]);
        return { accession, error: null, purchases: num(saved?.["purchases"]) };
      }
      const purchases = "purchases" in result ? await this.insertPurchaseRows(tx, result.purchases) : 0;
      if (purchases) await tx.run(UPDATE_FILING_PURCHASES, [purchases, jobId, day, accession]);
      return { accession, error, purchases };
    });
  }

  private mapPurchase(row: Row): Purchase {
    return {
      accession: str(row["accession"]),
      filed: str(row["filed"]),
      issuerCik: str(row["issuer_cik"]),
      issuerName: str(row["issuer_name"]),
      ticker: str(row["ticker"]),
      ownerCik: str(row["owner_cik"]),
      ownerName: str(row["owner_name"]),
      role: str(row["role"]),
      officerTitle: str(row["officer_title"]),
      isDirector: num(row["is_director"]) === 1,
      isOfficer: num(row["is_officer"]) === 1,
      isTenPercent: num(row["is_ten_percent"]) === 1,
      tradeDate: str(row["trade_date"]),
      code: str(row["code"]),
      shares: num(row["shares"]),
      price: num(row["price"]),
      acquiredDisposed: str(row["acquired_disposed"]),
      sharesAfter: num(row["shares_after"]),
      ...(row["ownership_json"] ? {
        ownership: row["ownership_json"] as NonNullable<Purchase["ownership"]>,
      } : {}),
      plan10b5_1: num(row["plan_10b5_1"]) === 1,
      market: str(row["market"]) || "US",
      value: num(row["value"]),
      stakeChangePct: nullableNum(row["stake_change_pct"]),
    };
  }

  async purchasesFiledOn(day: string): Promise<Purchase[]> {
    const rows = await this.runner.all(
      "SELECT * FROM purchases WHERE filed = ? ORDER BY accession, trade_date, id",
      [day],
    );
    return rows.map((row) => this.mapPurchase(row));
  }

  async allPurchasesForIssuer(issuerCik: string, bounds?: PurchaseHistoryBounds): Promise<Purchase[]> {
    const clauses = ["issuer_cik = ?"];
    const params: SqlValue[] = [issuerCik];
    const detection = bounds?.clusterWindowFrom !== undefined && bounds.ownerCik !== undefined &&
      bounds.ownerName !== undefined && bounds.tradeDateFrom && bounds.tradeDateTo;
    if (detection) {
      clauses.push(
        "((trade_date >= ? AND trade_date <= ?) OR (((btrim(owner_cik) <> '' AND btrim(owner_cik) = ?) OR (btrim(owner_cik) = '' AND lower(btrim(owner_name)) = lower(?))) AND trade_date >= ? AND trade_date <= ?))",
      );
      params.push(
        bounds.clusterWindowFrom as string, bounds.tradeDateTo as string,
        (bounds.ownerCik as string).trim(), (bounds.ownerName as string).trim(),
        bounds.tradeDateFrom as string, bounds.tradeDateTo as string,
      );
    } else {
      if (bounds?.tradeDateFrom) {
        clauses.push("trade_date >= ?");
        params.push(bounds.tradeDateFrom);
      }
      if (bounds?.tradeDateTo) {
        clauses.push("trade_date <= ?");
        params.push(bounds.tradeDateTo);
      }
    }
    if (bounds?.filedOnOrBefore) {
      clauses.push("filed <= ?");
      params.push(bounds.filedOnOrBefore);
    }
    const rows = await this.runner.all(
      `SELECT * FROM purchases WHERE ${clauses.join(" AND ")} ORDER BY trade_date ASC, accession ASC`,
      params,
    );
    return rows.map((row) => this.mapPurchase(row));
  }

  async purchasesForOwner(ownerCik: string, issuerCik: string): Promise<Purchase[]> {
    const rows = await this.runner.all(
      "SELECT * FROM purchases WHERE owner_cik = ? AND issuer_cik = ? ORDER BY trade_date ASC",
      [ownerCik, issuerCik],
    );
    return rows.map((row) => this.mapPurchase(row));
  }

  async recentPurchases(limit = 20): Promise<Purchase[]> {
    const rows = await this.runner.all(
      "SELECT * FROM purchases ORDER BY trade_date DESC, filed DESC, created_at DESC LIMIT ?",
      [limit],
    );
    return rows.map((row) => this.mapPurchase(row));
  }

  async searchPurchases(query: string, limit = 100): Promise<Purchase[]> {
    const term = query.trim();
    if (!term) return this.recentPurchases(limit);
    const pattern = likePattern(term);
    const rows = await this.runner.all(
      `
        SELECT * FROM purchases
        WHERE ticker ILIKE ? ESCAPE '!'
           OR issuer_name ILIKE ? ESCAPE '!'
           OR owner_name ILIKE ? ESCAPE '!'
           OR role ILIKE ? ESCAPE '!'
           OR officer_title ILIKE ? ESCAPE '!'
           OR accession ILIKE ? ESCAPE '!'
        ORDER BY trade_date DESC, filed DESC, created_at DESC
        LIMIT ?
      `,
      [pattern, pattern, pattern, pattern, pattern, pattern, limit],
    );
    return rows.map((row) => this.mapPurchase(row));
  }

  // ------------------------------------------------------------------ signals

  async insertSignal(
    event: SignalEvent,
    synthetic = false,
    status: "alert" | "watchlist" = "alert",
  ): Promise<boolean> {
    return this.insertSignalRow(this.runner, event, synthetic, status);
  }

  private async insertSignalRow(
    runner: PgQueryable,
    event: SignalEvent,
    synthetic: boolean,
    status: "alert" | "watchlist",
  ): Promise<boolean> {
    const inserted = await runner.run(
      `
      INSERT INTO signals (
        event_id, kind, ticker, issuer_cik, issuer_name, window_days, insider_count,
        total_value, score, priority, title, summary, generated_at, payload, synthetic,
        status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id) DO NOTHING
    `,
      [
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
      ],
    );
    return inserted > 0;
  }

  async updateSignalPayload(event: SignalEvent): Promise<void> {
    await this.runner.run(
      "UPDATE signals SET payload = ?, summary = ?, score = ?, priority = ? WHERE event_id = ?",
      [JSON.stringify(event), event.summary, event.score, event.priority, event.event_id],
    );
  }

  private mapSignal(row: Row): SignalEvent {
    const event = JSON.parse(str(row["payload"])) as SignalEvent;
    const status = str(row["status"] || "alert");
    event.priority = normalizePriority(String(event.priority ?? ""));
    event.status = status === "watchlist" ? "watchlist" : "alert";
    event.delivered = row["delivered"] === true;
    return event;
  }

  async listSignals(
    limit = 50,
    filters: SignalFilters = {},
  ): Promise<SignalEvent[]> {
    const { where, direction, params } = signalListSearch(filters);
    const rows = await this.runner.all(
      `SELECT payload, status, EXISTS (
        SELECT 1 FROM deliveries d WHERE d.event_id = signals.event_id
          AND d.channel = 'telegram' AND d.status IN ('sent', 'mock')
      ) AS delivered FROM signals ${where} ORDER BY generated_at ${direction}, event_id LIMIT ?`,
      [...params, limit],
    );
    return rows.map((row) => this.mapSignal(row));
  }

  async getSignal(eventId: string): Promise<SignalEvent | null> {
    const row = await this.runner.get(
      `SELECT payload, status, EXISTS (
        SELECT 1 FROM deliveries d WHERE d.event_id = signals.event_id
          AND d.channel = 'telegram' AND d.status IN ('sent', 'mock')
      ) AS delivered FROM signals WHERE event_id = ?`,
      [eventId],
    );
    if (!row) return null;
    return this.mapSignal(row);
  }

  async hasSignal(eventId: string): Promise<boolean> {
    return Boolean(await this.runner.get("SELECT 1 FROM signals WHERE event_id = ?", [eventId]));
  }

  async signalCount(): Promise<number> {
    const row = await this.runner.get("SELECT COUNT(*) AS count FROM signals");
    return num(row?.["count"]);
  }

  async signalsNeedingEval(limit = 25, filedBefore?: string): Promise<SignalEvent[]> {
    const rows = await this.runner.all(
      `
      WITH signal_filings AS (
        SELECT event_id, payload, generated_at, eval_checked_at, synthetic,
          CASE WHEN payload::jsonb->>'sec_url' LIKE '%/__________-__-______.txt'
            THEN LEFT(RIGHT(payload::jsonb->>'sec_url', 24), 20)
            ELSE payload::jsonb->>'accession' END AS trigger_accession
        FROM signals
        WHERE status IN ('alert', 'watchlist') AND UPPER(TRIM(ticker)) NOT IN ('', 'N/A')
      ), signals_with_dates AS (
        SELECT s.*, COALESCE(NULLIF(s.payload::jsonb->>'filing_date', ''),
            NULLIF(f.filed, ''),
            (SELECT MAX(NULLIF(p.filed, '')) FROM purchases p WHERE p.accession = s.trigger_accession)
          ) AS filing_date
        FROM signal_filings s
        LEFT JOIN seen_filings f ON f.accession = s.trigger_accession
      )
      SELECT s.payload, s.filing_date FROM signals_with_dates s
      WHERE (CAST(? AS TEXT) IS NULL OR (s.synthetic = 0 AND s.filing_date < ?))
        AND (SELECT COUNT(*) FROM evals e WHERE e.event_id = s.event_id AND e.source = ?
          AND e.horizon IN (${EVAL_HORIZONS_SQL})
          AND (e.source = 'synthetic' OR e.filing_date = s.filing_date)) < ${HORIZONS.length}
      ORDER BY s.eval_checked_at ASC NULLS FIRST, COALESCE(s.filing_date, s.generated_at), s.event_id
      LIMIT ?
    `,
      [filedBefore ?? null, filedBefore ?? null, filedBefore ? "yahoo" : "synthetic", limit],
    );
    return rows.map((row) => {
      const event = JSON.parse(str(row["payload"])) as SignalEvent;
      if (row["filing_date"]) event.filing_date = str(row["filing_date"]);
      return event;
    });
  }

  async markSignalEvalChecked(eventId: string, checkedAt: string): Promise<void> {
    await this.runner.run("UPDATE signals SET eval_checked_at = ? WHERE event_id = ?", [checkedAt, eventId]);
  }

  // --------------------------------------------------------------- seen files

  async markSeenFilings(
    filings: ReadonlyArray<{ accession: string; formType?: string; filed?: string }>,
  ): Promise<number> {
    if (filings.length === 0) return 0;
    const now = new Date().toISOString();
    return this.transaction(async (tx) => {
      let inserted = 0;
      for (const filing of filings) {
        if (!filing.accession) continue;
        inserted += await tx.run(
          `INSERT INTO seen_filings (accession, form_type, filed, processed_at)
           VALUES (?, ?, ?, ?) ON CONFLICT (accession) DO NOTHING`,
          [filing.accession, filing.formType ?? "4", filing.filed ?? "", now],
        );
        await tx.run("DELETE FROM live_filings WHERE accession = ?", [filing.accession]);
      }
      return inserted;
    });
  }

  async hasSeenFiling(accession: string): Promise<boolean> {
    const row = await this.runner.get(
      "SELECT 1 AS seen FROM seen_filings WHERE accession = ?",
      [accession],
    );
    return Boolean(row);
  }

  async queueLiveFilings(filings: readonly QueuedFiling[]): Promise<void> {
    if (filings.length === 0) return;
    await this.runner.run(`
      INSERT INTO live_filings (accession, cik, filed, form)
      SELECT accession, cik, filed, form
      FROM jsonb_to_recordset(?::jsonb) f(accession TEXT, cik TEXT, filed TEXT, form TEXT)
      WHERE NOT EXISTS (SELECT 1 FROM seen_filings s WHERE s.accession = f.accession)
      ON CONFLICT (accession) DO NOTHING
    `, [JSON.stringify(filings)]);
  }

  async pendingLiveFilings(limit: number): Promise<PendingFiling[]> {
    const rows = await this.runner.all(`
      SELECT accession, cik, filed, form, downloaded_purchases FROM live_filings f
      WHERE next_attempt_at <= now()
        AND NOT EXISTS (SELECT 1 FROM seen_filings s WHERE s.accession = f.accession)
      ORDER BY filed, accession LIMIT ?
    `, [limit]);
    return rows.map((row) => ({
      accession: str(row["accession"]), cik: str(row["cik"]), filed: str(row["filed"]), form: str(row["form"]),
      downloadedPurchases: row["downloaded_purchases"] as Purchase[] | null,
    }));
  }

  async stageLiveFiling(accession: string, purchases: readonly Purchase[]): Promise<void> {
    await this.runner.run(`
      UPDATE live_filings
      SET downloaded_purchases = ?, attempts = 0, last_error_code = NULL
      WHERE accession = ? AND downloaded_purchases IS NULL
    `, [JSON.stringify(purchases), accession]);
  }

  async deferLiveFiling(accession: string, errorCode: string): Promise<void> {
    await this.runner.run(`
      UPDATE live_filings SET attempts = attempts + 1, last_error_code = ?,
        next_attempt_at = now() + interval '1 minute' * power(2, LEAST(attempts, 6))
      WHERE accession = ?
    `, [errorCode, accession]);
  }

  // --------------------------------------------------------------- deliveries

  async recordDelivery(input: DeliveryInput): Promise<void> {
    await this.runner.run(
      `
      INSERT INTO deliveries (
        event_id, channel, chunk_index, status, message_id, attempts, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT (event_id, channel, chunk_index) DO UPDATE SET
        status = excluded.status,
        message_id = COALESCE(excluded.message_id, deliveries.message_id),
        attempts = deliveries.attempts + 1,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `,
      [
        input.eventId,
        input.channel,
        input.chunkIndex,
        input.status,
        input.messageId ?? null,
        input.error ?? null,
        new Date().toISOString(),
      ],
    );
  }

  async deliveredChunks(eventId: string, channel = "telegram"): Promise<number[]> {
    const rows = await this.runner.all(
      "SELECT chunk_index FROM deliveries WHERE event_id = ? AND channel = ? AND status IN ('sent', 'mock') ORDER BY chunk_index",
      [eventId, channel],
    );
    return rows.map((row) => num(row["chunk_index"]));
  }

  async deliveryRows(limit = 200): Promise<DeliveryRow[]> {
    const rows = await this.runner.all(
      "SELECT * FROM deliveries ORDER BY updated_at DESC LIMIT ?",
      [limit],
    );
    return rows.map((row) => this.mapDelivery(row));
  }

  async deliveriesForEvents(eventIds: readonly string[]): Promise<DeliveryRow[]> {
    if (!eventIds.length) return [];
    const placeholders = eventIds.map(() => "?").join(", ");
    const rows = await this.runner.all(
      `SELECT * FROM deliveries WHERE event_id IN (${placeholders}) ORDER BY updated_at DESC`,
      eventIds,
    );
    return rows.map((row) => this.mapDelivery(row));
  }

  private mapDelivery(row: Row): DeliveryRow {
    return {
      eventId: str(row["event_id"]),
      channel: str(row["channel"]),
      chunkIndex: num(row["chunk_index"]),
      status: str(row["status"]) as DeliveryRow["status"],
      messageId: row["message_id"] === null ? null : str(row["message_id"]),
      attempts: num(row["attempts"]),
      lastError: row["last_error"] === null ? null : str(row["last_error"]),
      updatedAt: str(row["updated_at"]),
    };
  }

  // -------------------------------------------------------------------- evals

  async upsertEvals(rows: readonly EvalRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    return this.transaction(async (tx) => {
      let written = 0;
      for (const row of rows) {
        await tx.run(
          `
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
        `,
          [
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
          ],
        );
        written += 1;
      }
      return written;
    });
  }

  async evalsForEvent(eventId: string): Promise<EvalRow[]> {
    const rows = await this.runner.all(
      `SELECT * FROM evals WHERE event_id = ? AND horizon IN (${EVAL_HORIZONS_SQL})
        AND (source <> 'yahoo' OR filing_date IS NOT NULL) ORDER BY horizon ASC`,
      [eventId],
    );
    return rows.map(this.mapEval);
  }

  async recentEvals(limit: number, { horizon, offset = 0, cohort, ruleset, source }: EvalFilters = {}): Promise<EvalResult[]> {
    const rows = await this.runner.all(
      `SELECT e.*, s.status AS signal_status, s.payload::jsonb #>> '{ruleset,id}' AS ruleset_id
        FROM evals e LEFT JOIN signals s ON s.event_id = e.event_id
        WHERE e.horizon IN (${EVAL_HORIZONS_SQL}) AND (CAST(? AS INTEGER) IS NULL OR e.horizon = ?)
        AND (CAST(? AS TEXT) IS NULL OR s.status = ?) AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
        AND (CAST(? AS TEXT) IS NULL OR COALESCE(s.payload::jsonb #>> '{ruleset,id}', 'legacy') = ?)
        AND (CAST(? AS TEXT) IS NULL OR e.source = ?)
        ORDER BY e.evaluated_at DESC, e.event_id ASC, e.horizon ASC LIMIT ? OFFSET ?`,
      [horizon ?? null, horizon ?? null, cohort ?? null, cohort ?? null,
        ruleset ?? null, ruleset ?? null, source ?? null, source ?? null, limit, offset],
    );
    return rows.map((row) => {
      const status = row["signal_status"];
      return {
        ...this.mapEval(row),
        status: status === "alert" || status === "watchlist" ? status : null,
        ...(row["ruleset_id"] ? { rulesetId: str(row["ruleset_id"]) } : {}),
      };
    });
  }

  async evaluationSummary(horizon: Horizon, cohort?: EvalCohort, { ruleset, source }: EvaluationScope = {}): Promise<EvalSummary> {
    const row = await this.runner.get(`
      SELECT COUNT(*) AS total, COUNT(e.excess_pct) AS comparable,
        AVG(e.return_pct) AS avg_return, AVG(e.excess_pct) AS avg_excess
      FROM evals e LEFT JOIN signals s ON s.event_id = e.event_id
      WHERE e.horizon = ? AND (CAST(? AS TEXT) IS NULL OR s.status = ?)
        AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
        AND (CAST(? AS TEXT) IS NULL OR COALESCE(s.payload::jsonb #>> '{ruleset,id}', 'legacy') = ?)
        AND (CAST(? AS TEXT) IS NULL OR e.source = ?)
    `, [horizon, cohort ?? null, cohort ?? null, ruleset ?? null, ruleset ?? null, source ?? null, source ?? null]);
    return {
      total: num(row?.["total"]),
      comparable: num(row?.["comparable"]),
      avgReturn: nullableNum(row?.["avg_return"]),
      avgExcess: nullableNum(row?.["avg_excess"]),
    };
  }

  private mapEval(row: Row): EvalRow {
    return {
      ...(row["filing_date"] ? { filingDate: str(row["filing_date"]) } : {}),
      eventId: str(row["event_id"]),
      ticker: str(row["ticker"]),
      horizon: num(row["horizon"]),
      entryDate: str(row["entry_date"]),
      entryPrice: num(row["entry_price"]),
      returnPct: nullableNum(row["return_pct"]),
      spyReturnPct: nullableNum(row["spy_return_pct"]),
      excessPct: nullableNum(row["excess_pct"]),
      source: str(row["source"]) as "yahoo" | "synthetic",
      evaluatedAt: str(row["evaluated_at"]),
    };
  }

  // ---------------------------------------------------------- correlation state

  async getState(key: string): Promise<CorrelationState | null> {
    const row = await this.runner.get("SELECT * FROM correlation_state WHERE state_key = ?", [key]);
    if (!row) return null;
    return {
      key: str(row["state_key"]),
      lastCount: num(row["last_count"]),
      lastTotal: num(row["last_total"]),
      lastEventId: str(row["last_event_id"]),
      expiresAt: str(row["expires_at"]),
    };
  }

  async upsertState(input: CorrelationUpdate): Promise<void> {
    await this.writeState(this.runner, input);
  }

  private async writeState(runner: PgQueryable, input: CorrelationUpdate): Promise<void> {
    const now = new Date().toISOString();
    await runner.run(
      `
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
    `,
      [
        input.key,
        input.issuerKey,
        input.lastCount,
        input.lastTotal,
        input.lastEventId,
        now,
        input.expiresAt,
        now,
      ],
    );
  }

  async getAppState(key: string): Promise<string | null> {
    const row = await this.runner.get("SELECT payload FROM app_state WHERE state_key = ?", [key]);
    return row ? str(row["payload"]) : null;
  }

  async setAppState(key: string, payload: string): Promise<void> {
    const now = new Date().toISOString();
    await this.runner.run(
      `
      INSERT INTO app_state (state_key, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT (state_key) DO UPDATE SET
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `,
      [key, payload, now],
    );
  }

  // --------------------------------------------------------------- candidates

  private mapCandidate(row: Row): CandidateRow {
    const event = JSON.parse(str(row["payload"])) as SignalEvent;
    event.priority = normalizePriority(String(event.priority ?? ""));
    const deliveryPolicy = row["delivery_policy"];
    let codes: ReasonCode[] = [];
    try {
      const parsed = JSON.parse(str(row["reason_codes"] || "[]")) as unknown;
      if (Array.isArray(parsed)) {
        codes = parsed.filter((code): code is ReasonCode =>
          (REASON_CODES as readonly string[]).includes(String(code)),
        );
      }
    } catch {
      codes = [];
    }
    return {
      eventId: str(row["event_id"]),
      event,
      baseScore: num(row["base_score"]),
      weightedScore: num(row["weighted_score"]),
      reasonCodes: codes,
      accession: str(row["accession"]),
      tradeDate: str(row["trade_date"]) || latestTradeDate(event),
      filed: str(row["filed"]),
      createdAt: str(row["created_at"]),
      status: str(row["status"] || "pending") as CandidateStatus,
      updatedAt: str(row["updated_at"]),
      correlation: (row["correlation_update"] ?? undefined) as CorrelationUpdate | undefined,
      deliveryPolicy: deliveryPolicy === "send" || deliveryPolicy === "skip" ? deliveryPolicy : undefined,
    };
  }

  async insertCandidate(input: CandidateInput): Promise<boolean> {
    return this.insertCandidateRow(this.runner, input);
  }

  private async insertCandidateRow(runner: PgQueryable, input: CandidateInput): Promise<boolean> {
    const now = new Date().toISOString();
    const inserted = await runner.run(
      `
      INSERT INTO candidates (
        event_id, payload, base_score, weighted_score, reason_codes, accession,
        trade_date, filed, created_at, status, updated_at, correlation_update, delivery_policy
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id) DO NOTHING
    `,
      [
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
        input.correlation ? JSON.stringify(input.correlation) : null,
        input.deliveryPolicy ?? null,
      ],
    );
    return inserted > 0;
  }

  async finalizeCandidate(input: CandidateFinalization): Promise<{ finalized: boolean; signalInserted: boolean }> {
    return this.transaction(async (tx) => {
      if (input.candidate) await this.insertCandidateRow(tx, input.candidate);
      const updated = await tx.run(`
        UPDATE candidates SET status = ?, updated_at = ?
        WHERE event_id = ? AND status IN ('pending', 'selected')
      `, [input.status, new Date().toISOString(), input.eventId]);
      if (!updated) return { finalized: false, signalInserted: false };

      let signalInserted = false;
      if (input.event && (input.status === "alert" || input.status === "watchlist")) {
        signalInserted = await this.insertSignalRow(tx, input.event, input.event.synthetic === true, input.status);
      }
      if (input.decision) await this.writeDecision(tx, input.decision);
      await this.writeState(tx, input.correlation);
      if (signalInserted && input.status === "alert" && input.delivery) {
        await tx.run("INSERT INTO delivery_outbox (event_id, send, chunks) VALUES (?, ?, ?)", [
          input.eventId, input.delivery.send ? "true" : "false",
          input.delivery.chunks ? JSON.stringify(input.delivery.chunks) : null,
        ]);
      }
      return { finalized: true, signalInserted };
    });
  }

  async claimDelivery(eventId?: string): Promise<DeliveryClaim | null> {
    const token = randomUUID();
    const row = await this.runner.get(`
      WITH due AS (
        SELECT event_id FROM delivery_outbox
        WHERE completed_at IS NULL AND next_attempt_at <= now()
          AND (lease_until IS NULL OR lease_until <= now())
          AND (CAST(? AS TEXT) IS NULL OR event_id = ?)
        ORDER BY next_attempt_at, event_id
        LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE delivery_outbox q
      SET lease_token = ?, lease_until = now() + interval '15 minutes', attempts = q.attempts + 1
      FROM due, signals s WHERE q.event_id = due.event_id AND s.event_id = due.event_id
      RETURNING s.payload, q.send, q.attempts, q.chunks
    `, [eventId ?? null, eventId ?? null, token]);
    if (!row) return null;
    return {
      event: JSON.parse(str(row["payload"])) as SignalEvent,
      token,
      send: row["send"] === true,
      attempts: num(row["attempts"]),
      chunks: Array.isArray(row["chunks"]) ? row["chunks"].filter((chunk): chunk is string => typeof chunk === "string") : undefined,
    };
  }

  async finishDelivery(input: { eventId: string; token: string; retryAt?: string; error?: string }): Promise<void> {
    await this.runner.run(`
      UPDATE delivery_outbox
      SET completed_at = CASE WHEN CAST(? AS TIMESTAMPTZ) IS NULL THEN now() ELSE NULL END,
          next_attempt_at = COALESCE(CAST(? AS TIMESTAMPTZ), next_attempt_at), last_error = ?,
          lease_token = NULL, lease_until = NULL
      WHERE event_id = ? AND lease_token = ?
    `, [input.retryAt ?? null, input.retryAt ?? null, input.error ?? null, input.eventId, input.token]);
  }

  async getCandidate(eventId: string): Promise<CandidateRow | null> {
    const row = await this.runner.get("SELECT * FROM candidates WHERE event_id = ?", [eventId]);
    return row ? this.mapCandidate(row) : null;
  }

  async hasCandidate(eventId: string): Promise<boolean> {
    return Boolean(await this.runner.get("SELECT 1 FROM candidates WHERE event_id = ?", [eventId]));
  }

  async listCandidates(status?: CandidateStatus, limit = 100, query = ""): Promise<CandidateRow[]> {
    const order =
      "COALESCE(NULLIF(filed, ''), substr(created_at, 1, 10)) DESC, " +
      "trade_date DESC, created_at DESC, event_id DESC";
    const { clauses, params } = signalTextSearch(query, "candidates");
    if (status) {
      clauses.unshift("status = ?");
      params.unshift(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.runner.all(
      `SELECT * FROM candidates ${where} ORDER BY ${order} LIMIT ?`,
      [...params, limit],
    );
    return rows.map((row) => this.mapCandidate(row));
  }

  async pendingCandidates(limit = 20, filed?: string): Promise<CandidateRow[]> {
    const rows = await this.runner.all(
      "SELECT * FROM candidates WHERE status = 'pending' " + (filed ? "AND filed = ? " : "") +
        "ORDER BY weighted_score DESC, created_at ASC, event_id ASC LIMIT ?",
      filed ? [filed, limit] : [limit],
    );
    return rows.map((row) => this.mapCandidate(row));
  }

  async requeueSelectedCandidates(filed?: string): Promise<number> {
    return this.runner.run(
      "UPDATE candidates SET status = 'pending', updated_at = ? WHERE status = 'selected'" +
        (filed ? " AND filed = ?" : ""),
      [new Date().toISOString(), ...(filed ? [filed] : [])],
    );
  }

  async updateCandidateStatus(eventId: string, status: CandidateStatus): Promise<void> {
    await this.runner.run(
      "UPDATE candidates SET status = ?, updated_at = ? WHERE event_id = ?",
      [status, new Date().toISOString(), eventId],
    );
  }

  async updateCandidateWeightedScore(eventId: string, weightedScore: number): Promise<void> {
    await this.runner.run(
      "UPDATE candidates SET weighted_score = ?, updated_at = ? WHERE event_id = ?",
      [Math.round(weightedScore), new Date().toISOString(), eventId],
    );
  }

  async reasonCodesForEvent(eventId: string): Promise<ReasonCode[]> {
    const candidate = await this.getCandidate(eventId);
    if (candidate) return candidate.reasonCodes;
    const signal = await this.getSignal(eventId);
    return signal?.reason_codes ?? [];
  }

  // --------------------------------------------------------------- news items

  async insertNewsItems(
    eventId: string,
    items: ReadonlyArray<{
      title: string;
      url: string;
      source: string;
      publishedAt: string;
      relevance: number;
      reason: string;
    }>,
  ): Promise<number> {
    if (items.length === 0) return 0;
    const now = new Date().toISOString();
    return this.transaction(async (tx) => {
      let inserted = 0;
      for (const item of items) {
        inserted += await tx.run(
          `INSERT INTO news_items (
            event_id, title, url, source, published_at, relevance, reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id, url) DO NOTHING`,
          [
            eventId,
            item.title,
            item.url,
            item.source,
            item.publishedAt,
            Math.round(item.relevance),
            item.reason,
            now,
          ],
        );
      }
      return inserted;
    });
  }

  async newsForEvent(eventId: string): Promise<NewsRow[]> {
    const rows = await this.runner.all(
      "SELECT * FROM news_items WHERE event_id = ? ORDER BY relevance DESC, created_at ASC",
      [eventId],
    );
    return rows.map((row) => ({
      eventId: str(row["event_id"]),
      title: str(row["title"]),
      url: str(row["url"]),
      source: str(row["source"]),
      publishedAt: str(row["published_at"]),
      relevance: num(row["relevance"]),
      reason: str(row["reason"]),
      createdAt: str(row["created_at"]),
    }));
  }

  // ---------------------------------------------------------- agent decisions

  async insertDecision(input: AgentDecisionInput): Promise<string> {
    return this.writeDecision(this.runner, input);
  }

  private async writeDecision(runner: PgQueryable, input: AgentDecisionInput): Promise<string> {
    const decisionId = randomUUID();
    await runner.run(
      `
      INSERT INTO agent_decisions (
        decision_id, event_id, stage, action, priority, confidence, rationale,
        model, prompt_version, fallback, input_summary, output, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      [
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
      ],
    );
    return decisionId;
  }

  async listDecisions(
    limit = 50,
    filters: { action?: string; stage?: string } = {},
  ): Promise<AgentDecisionRow[]> {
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
    const rows = await this.runner.all(
      `SELECT * FROM agent_decisions ${where} ORDER BY created_at DESC, decision_id DESC LIMIT ?`,
      params,
    );
    return rows.map((row) => {
      let inputSummary: Record<string, unknown> = {};
      let output: Record<string, unknown> = {};
      try {
        inputSummary = JSON.parse(str(row["input_summary"] || "{}")) as Record<string, unknown>;
      } catch {
        inputSummary = {};
      }
      try {
        output = JSON.parse(str(row["output"] || "{}")) as Record<string, unknown>;
      } catch {
        output = {};
      }
      return {
        decisionId: str(row["decision_id"]),
        eventId: str(row["event_id"]),
        stage: str(row["stage"]) as AgentDecisionInput["stage"],
        action: str(row["action"]),
        priority: normalizePriority(str(row["priority"])),
        confidence: num(row["confidence"]),
        rationale: str(row["rationale"]),
        model: str(row["model"]),
        promptVersion: str(row["prompt_version"]),
        fallback: num(row["fallback"]) === 1,
        inputSummary,
        output,
        createdAt: str(row["created_at"]),
        ticker: str(inputSummary["ticker"]),
        secUrl: str(inputSummary["sec_url"]),
      };
    });
  }

  // ------------------------------------------------------------------ weights

  async weightRows(): Promise<WeightRow[]> {
    const rows = await this.runner.all("SELECT * FROM weights ORDER BY code ASC");
    return rows.map((row) => ({
      code: str(row["code"]),
      value: num(row["value"]),
      samples: num(row["samples"]),
      updatedAt: str(row["updated_at"]),
    }));
  }

  async weightMap(): Promise<Map<string, WeightRow>> {
    return new Map((await this.weightRows()).map((row) => [row.code, row]));
  }

  async unappliedEvals(horizon: number): Promise<EvalRow[]> {
    const rows = await this.runner.all(
      `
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
    `,
      [horizon],
    );
    return rows.map(this.mapEval);
  }

  async feedbackApplied(eventId: string, horizon: number): Promise<boolean> {
    const row = await this.runner.get(
      "SELECT 1 AS applied FROM feedback_applied WHERE event_id = ? AND horizon = ?",
      [eventId, horizon],
    );
    return Boolean(row);
  }

  async markFeedbackApplied(eventId: string, horizon: number): Promise<void> {
    await this.runner.run(
      "INSERT INTO feedback_applied (event_id, horizon, applied_at) VALUES (?, ?, ?) ON CONFLICT (event_id, horizon) DO NOTHING",
      [eventId, horizon, new Date().toISOString()],
    );
  }

  async applyFeedbackForEvent(input: {
    eventId: string;
    horizon: number;
    excessPct: number;
    codes: readonly ReasonCode[];
    learningRate: number;
    min: number;
    max: number;
  }): Promise<FeedbackApplication> {
    return this.transaction(async (tx) => {
      const applied = await tx.run(
        "INSERT INTO feedback_applied (event_id, horizon, applied_at) VALUES (?, ?, ?) ON CONFLICT (event_id, horizon) DO NOTHING",
        [input.eventId, input.horizon, new Date().toISOString()],
      );
      if (applied === 0) return { applied: false, changes: [] };

      const now = new Date().toISOString();
      const changes: WeightChange[] = [];
      const deltaUnit = Math.max(-1, Math.min(1, input.excessPct * 10));
      const delta = deltaUnit * input.learningRate;

      // Concurrent horizon applications take reason locks in the same order.
      for (const code of [...input.codes].sort()) {
        await tx.run(
          "INSERT INTO weights (code, value, samples, updated_at) VALUES (?, 1.0, 0, ?) ON CONFLICT (code) DO NOTHING",
          [code, now],
        );
        const row = await tx.get("SELECT * FROM weights WHERE code = ? FOR UPDATE", [code]);
        const oldValue = num(row?.["value"] ?? 1);
        const samples = num(row?.["samples"]) + 1;
        const newValue =
          Math.round(Math.max(input.min, Math.min(input.max, oldValue + delta)) * 1_000_000) /
          1_000_000;
        await tx.run("UPDATE weights SET value = ?, samples = ?, updated_at = ? WHERE code = ?", [
          newValue,
          samples,
          now,
          code,
        ]);
        await tx.run(
          `INSERT INTO weight_history (
            code, old_value, new_value, event_id, horizon, excess_pct, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [code, oldValue, newValue, input.eventId, input.horizon, input.excessPct, now],
        );
        changes.push({ code, oldValue, newValue, samples });
      }
      return { applied: true, changes };
    });
  }

  async forgetSeenFilings(accessions: readonly string[]): Promise<number> {
    const unique = [...new Set(accessions.filter(Boolean))];
    if (unique.length === 0) return 0;
    return this.transaction(async (tx) => {
      let removed = 0;
      for (let offset = 0; offset < unique.length; offset += 500) {
        const batch = unique.slice(offset, offset + 500);
        const placeholders = batch.map(() => "?").join(", ");
        removed += await tx.run(
          `DELETE FROM seen_filings WHERE accession IN (${placeholders})`,
          batch,
        );
      }
      return removed;
    });
  }

  // -------------------------------------------------------------------- stats

  async adminCounts(): Promise<AdminCounts> {
    const candidates = await this.runner.all(
      "SELECT status, COUNT(*) AS count FROM candidates GROUP BY status",
    );
    const decisions = await this.runner.all(
      "SELECT stage, action, COUNT(*) AS count FROM agent_decisions GROUP BY stage, action",
    );
    const deliveries = await this.runner.all(
      "SELECT status, COUNT(*) AS count FROM deliveries GROUP BY status",
    );
    const signals = await this.runner.all(
      "SELECT status, COUNT(*) AS count FROM signals GROUP BY status",
    );
    const purchases = await this.runner.get(
      `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last_7d,
        MAX(trade_date) AS last_trade_date
      FROM purchases
    `,
      [new Date(Date.now() - 7 * 86_400_000).toISOString()],
    );
    const lastCandidate = await this.runner.get(
      "SELECT MAX(created_at) AS last_at FROM candidates",
    );
    const lastDecision = await this.runner.get(
      "SELECT MAX(created_at) AS last_at FROM agent_decisions",
    );

    const countMap = (rows: Row[], key: string[]): Record<string, number> => {
      const map: Record<string, number> = {};
      for (const row of rows) {
        const name = key.map((part) => str(row[part])).join(":");
        map[name] = num(row["count"]);
      }
      return map;
    };

    return {
      candidates: countMap(candidates, ["status"]),
      decisions: countMap(decisions, ["stage", "action"]),
      deliveries: countMap(deliveries, ["status"]),
      signals: countMap(signals, ["status"]),
      purchases: num(purchases?.["total"]),
      purchasesLast7d: num(purchases?.["last_7d"]),
      lastPurchaseTradeDate:
        purchases?.["last_trade_date"] === null || purchases?.["last_trade_date"] === undefined
          ? null
          : str(purchases["last_trade_date"]),
      lastCandidateAt:
        lastCandidate?.["last_at"] === null || lastCandidate?.["last_at"] === undefined
          ? null
          : str(lastCandidate["last_at"]),
      lastDecisionAt:
        lastDecision?.["last_at"] === null || lastDecision?.["last_at"] === undefined
          ? null
          : str(lastDecision["last_at"]),
    };
  }

  async storageBytes(): Promise<number> {
    const row = await this.runner.get(`
      SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ? AND c.relkind IN ('r', 'm')
    `, [this.schema]);
    return num(row?.["bytes"]);
  }

  async stats(): Promise<DbStats> {
    const row = await this.runner.get(`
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
        (SELECT COUNT(*) FROM live_filings) AS pending_filings,
        (SELECT COUNT(*) FROM delivery_outbox WHERE completed_at IS NULL) AS pending_deliveries,
        (SELECT COUNT(*) FROM delivery_outbox WHERE completed_at IS NOT NULL AND last_error IS NOT NULL) AS failed_deliveries,
        (SELECT MAX(generated_at) FROM signals) AS last_signal_at
    `);
    return {
      signals: num(row?.["signals"]),
      purchases: num(row?.["purchases"]),
      seenFilings: num(row?.["seen_filings"]),
      deliveredSignals: num(row?.["delivered_signals"]),
      evals: num(row?.["evals"]),
      candidates: num(row?.["candidates"]),
      pendingCandidates: num(row?.["pending_candidates"]),
      decisions: num(row?.["decisions"]),
      pendingFilings: num(row?.["pending_filings"]),
      pendingDeliveries: num(row?.["pending_deliveries"]),
      failedDeliveries: num(row?.["failed_deliveries"]),
      lastSignalAt: row?.["last_signal_at"] === null ? null : str(row?.["last_signal_at"]),
    };
  }
}
