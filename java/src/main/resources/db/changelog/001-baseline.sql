-- Schema shared with src/db-pg.ts (versions 1–6), managed by Liquibase.
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS purchases (
    id TEXT PRIMARY KEY, accession TEXT NOT NULL, filed TEXT NOT NULL,
    issuer_cik TEXT NOT NULL, issuer_name TEXT NOT NULL, ticker TEXT NOT NULL,
    owner_cik TEXT NOT NULL, owner_name TEXT NOT NULL, role TEXT NOT NULL, officer_title TEXT NOT NULL,
    is_director INTEGER NOT NULL, is_officer INTEGER NOT NULL, is_ten_percent INTEGER NOT NULL,
    trade_date TEXT NOT NULL, code TEXT NOT NULL, shares DOUBLE PRECISION NOT NULL,
    price DOUBLE PRECISION NOT NULL, acquired_disposed TEXT NOT NULL, shares_after DOUBLE PRECISION NOT NULL,
    ownership_json JSONB, plan_10b5_1 INTEGER NOT NULL, market TEXT NOT NULL,
    value DOUBLE PRECISION NOT NULL, stake_change_pct DOUBLE PRECISION, created_at TEXT NOT NULL
);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS ownership_json JSONB;
CREATE INDEX IF NOT EXISTS idx_purchases_issuer_window ON purchases (issuer_cik, trade_date, code);
CREATE INDEX IF NOT EXISTS idx_purchases_owner ON purchases (owner_cik, issuer_cik, trade_date);
CREATE INDEX IF NOT EXISTS idx_purchases_filed ON purchases (filed);

CREATE TABLE IF NOT EXISTS signals (
    event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, ticker TEXT NOT NULL, issuer_cik TEXT NOT NULL,
    issuer_name TEXT NOT NULL, window_days INTEGER NOT NULL, insider_count INTEGER NOT NULL,
    total_value DOUBLE PRECISION NOT NULL, score INTEGER NOT NULL, priority TEXT NOT NULL,
    title TEXT NOT NULL, summary TEXT NOT NULL, generated_at TEXT NOT NULL, payload TEXT NOT NULL,
    synthetic INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'alert',
    eval_checked_at TEXT, created_at TEXT NOT NULL
);
ALTER TABLE signals ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'alert';
ALTER TABLE signals ADD COLUMN IF NOT EXISTS eval_checked_at TEXT;
CREATE INDEX IF NOT EXISTS idx_signals_generated ON signals (generated_at DESC);
CREATE INDEX IF NOT EXISTS idx_signals_ticker ON signals (ticker, generated_at DESC);

CREATE TABLE IF NOT EXISTS seen_filings (
    accession TEXT PRIMARY KEY, form_type TEXT NOT NULL, filed TEXT NOT NULL, processed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS live_filings (
    accession TEXT PRIMARY KEY, cik TEXT NOT NULL, filed TEXT NOT NULL, form TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error_code TEXT
);
ALTER TABLE live_filings ADD COLUMN IF NOT EXISTS downloaded_purchases JSONB
    CHECK (jsonb_typeof(downloaded_purchases) = 'array');
CREATE INDEX IF NOT EXISTS idx_live_filings_queue ON live_filings (next_attempt_at, filed, accession);
CREATE TABLE IF NOT EXISTS filing_downloads (
    job_id TEXT NOT NULL, day TEXT NOT NULL, accession TEXT NOT NULL, error TEXT, purchases INTEGER NOT NULL,
    PRIMARY KEY (job_id, day, accession)
);

CREATE TABLE IF NOT EXISTS deliveries (
    event_id TEXT NOT NULL, channel TEXT NOT NULL, chunk_index INTEGER NOT NULL, status TEXT NOT NULL,
    message_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (event_id, channel, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries (status, channel);
CREATE TABLE IF NOT EXISTS delivery_outbox (
    event_id TEXT PRIMARY KEY REFERENCES signals(event_id), send BOOLEAN NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_token TEXT, lease_until TIMESTAMPTZ, last_error TEXT, completed_at TIMESTAMPTZ
);
ALTER TABLE delivery_outbox ADD COLUMN IF NOT EXISTS chunks JSONB;
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_ready ON delivery_outbox (next_attempt_at) WHERE completed_at IS NULL;

CREATE TABLE IF NOT EXISTS evals (
    event_id TEXT NOT NULL, ticker TEXT NOT NULL, horizon INTEGER NOT NULL, filing_date TEXT,
    entry_date TEXT NOT NULL, entry_price DOUBLE PRECISION NOT NULL, return_pct DOUBLE PRECISION,
    spy_return_pct DOUBLE PRECISION, excess_pct DOUBLE PRECISION, source TEXT NOT NULL, evaluated_at TEXT NOT NULL,
    PRIMARY KEY (event_id, horizon)
);
ALTER TABLE evals ADD COLUMN IF NOT EXISTS filing_date TEXT;
CREATE INDEX IF NOT EXISTS idx_evals_horizon_recent ON evals (horizon, evaluated_at DESC, event_id);

CREATE TABLE IF NOT EXISTS correlation_state (
    state_key TEXT PRIMARY KEY, issuer_key TEXT NOT NULL, last_count INTEGER NOT NULL,
    last_total DOUBLE PRECISION NOT NULL, last_event_id TEXT NOT NULL, last_published_at TEXT NOT NULL,
    expires_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_state (state_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS candidates (
    event_id TEXT PRIMARY KEY, payload TEXT NOT NULL, base_score INTEGER NOT NULL, weighted_score INTEGER NOT NULL,
    reason_codes TEXT NOT NULL, accession TEXT NOT NULL, trade_date TEXT NOT NULL DEFAULT '',
    filed TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    updated_at TEXT NOT NULL
);
ALTER TABLE candidates ADD COLUMN IF NOT EXISTS trade_date TEXT NOT NULL DEFAULT '';
ALTER TABLE candidates ADD COLUMN IF NOT EXISTS filed TEXT NOT NULL DEFAULT '';
ALTER TABLE candidates ADD COLUMN IF NOT EXISTS correlation_update JSONB;
ALTER TABLE candidates ADD COLUMN IF NOT EXISTS delivery_policy TEXT CHECK (delivery_policy IN ('send', 'skip'));
CREATE INDEX IF NOT EXISTS idx_candidates_status ON candidates (status, weighted_score DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_candidates_filed ON candidates (filed DESC, trade_date DESC);

CREATE TABLE IF NOT EXISTS news_items (
    event_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, source TEXT NOT NULL,
    published_at TEXT NOT NULL, relevance INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (event_id, url)
);
CREATE INDEX IF NOT EXISTS idx_news_event ON news_items (event_id, relevance DESC);
CREATE TABLE IF NOT EXISTS agent_decisions (
    decision_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, stage TEXT NOT NULL, action TEXT NOT NULL,
    priority TEXT NOT NULL, confidence INTEGER NOT NULL, rationale TEXT NOT NULL, model TEXT NOT NULL,
    prompt_version TEXT NOT NULL, fallback INTEGER NOT NULL, input_summary TEXT NOT NULL,
    output TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_created ON agent_decisions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_action ON agent_decisions (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_event ON agent_decisions (event_id, created_at ASC);

CREATE TABLE IF NOT EXISTS weights (
    code TEXT PRIMARY KEY, value DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    samples INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS weight_history (
    id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL, old_value DOUBLE PRECISION NOT NULL,
    new_value DOUBLE PRECISION NOT NULL, event_id TEXT NOT NULL, horizon INTEGER NOT NULL,
    excess_pct DOUBLE PRECISION NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_weight_history_code ON weight_history (code, created_at DESC);
CREATE TABLE IF NOT EXISTS feedback_applied (
    event_id TEXT NOT NULL, horizon INTEGER NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (event_id, horizon)
);
INSERT INTO schema_migrations(version) SELECT generate_series(1, 6) ON CONFLICT DO NOTHING;
