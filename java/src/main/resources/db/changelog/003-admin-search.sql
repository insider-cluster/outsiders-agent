-- Admin search indexes. The expression indexes must match the search
-- expressions in AdminQueries and PostgresPurchaseHistory exactly so the
-- planner can answer their ILIKE terms without casting every payload.
-- The changeset is fail-on-error=false: on a managed Postgres where pg_trgm
-- is unavailable the app still starts and admin search falls back to scans.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_signals_search_trgm ON signals USING gin ((
    COALESCE(payload::jsonb ->> 'ticker', '') || ' ' || COALESCE(payload::jsonb ->> 'issuer_name', '')
    || ' ' || COALESCE(payload::jsonb ->> 'kind', '') || ' ' || COALESCE(payload::jsonb ->> 'title', '')
    || ' ' || COALESCE(payload::jsonb ->> 'summary', '') || ' ' || COALESCE(payload::jsonb ->> 'explanation', '')
    || ' ' || COALESCE(payload::jsonb ->> 'news', '') || ' ' || COALESCE(payload::jsonb ->> 'similar', '')
    || ' ' || COALESCE(payload::jsonb ->> 'priority', '') || ' ' || COALESCE(payload::jsonb ->> 'accession', '')
    || ' ' || COALESCE(payload::jsonb ->> 'sec_url', '') || ' ' || event_id || ' ' || status
) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_candidates_search_trgm ON candidates USING gin ((
    COALESCE(payload::jsonb ->> 'ticker', '') || ' ' || COALESCE(payload::jsonb ->> 'issuer_name', '')
    || ' ' || COALESCE(payload::jsonb ->> 'kind', '') || ' ' || COALESCE(payload::jsonb ->> 'title', '')
    || ' ' || COALESCE(payload::jsonb ->> 'summary', '') || ' ' || COALESCE(payload::jsonb ->> 'explanation', '')
    || ' ' || COALESCE(payload::jsonb ->> 'news', '') || ' ' || COALESCE(payload::jsonb ->> 'similar', '')
    || ' ' || COALESCE(payload::jsonb ->> 'priority', '') || ' ' || COALESCE(payload::jsonb ->> 'accession', '')
    || ' ' || COALESCE(payload::jsonb ->> 'sec_url', '') || ' ' || event_id || ' ' || status
    || ' ' || COALESCE(payload::jsonb ->> 'reasons', '') || ' ' || COALESCE(payload::jsonb ->> 'members', '')
    || ' ' || reason_codes
) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_purchases_search_trgm ON purchases USING gin ((
    ticker || ' ' || issuer_name || ' ' || owner_name || ' ' || role || ' ' || officer_title || ' ' || accession
) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_purchases_recent ON purchases (trade_date DESC, filed DESC, created_at DESC);

-- Collect expression statistics so the planner uses the new indexes at once.
ANALYZE signals;
ANALYZE candidates;
ANALYZE purchases;
