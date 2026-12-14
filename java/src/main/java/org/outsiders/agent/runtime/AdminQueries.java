package org.outsiders.agent.runtime;

import tools.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
class AdminQueries {
    // Search text is built with || (not concat_ws) so the pg_trgm indexes in
    // 003-admin-search.sql match this expression exactly and answer ILIKE terms.
    private static final String SEARCH_FIELDS = """
            COALESCE(payload::jsonb ->> 'ticker', '') || ' ' || COALESCE(payload::jsonb ->> 'issuer_name', '')
            || ' ' || COALESCE(payload::jsonb ->> 'kind', '') || ' ' || COALESCE(payload::jsonb ->> 'title', '')
            || ' ' || COALESCE(payload::jsonb ->> 'summary', '') || ' ' || COALESCE(payload::jsonb ->> 'explanation', '')
            || ' ' || COALESCE(payload::jsonb ->> 'news', '') || ' ' || COALESCE(payload::jsonb ->> 'similar', '')
            || ' ' || COALESCE(payload::jsonb ->> 'priority', '') || ' ' || COALESCE(payload::jsonb ->> 'accession', '')
            || ' ' || COALESCE(payload::jsonb ->> 'sec_url', '')
            """;
    private static final String SIGNAL_SEARCH = "(" + SEARCH_FIELDS + "|| ' ' || event_id || ' ' || status)";
    private static final String CANDIDATE_SEARCH = "(" + SEARCH_FIELDS
            + "|| ' ' || event_id || ' ' || status || ' ' || COALESCE(payload::jsonb ->> 'reasons', '')"
            + " || ' ' || COALESCE(payload::jsonb ->> 'members', '') || ' ' || reason_codes)";
    private static final String EVALUATION_SCOPE = """
            FROM evals e LEFT JOIN signals s ON s.event_id=e.event_id
             WHERE e.horizon=:horizon AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
               AND (:cohort='' OR s.status=:cohort) AND (:source='' OR e.source=:source)
               AND (:ruleset='' OR COALESCE(s.payload::jsonb #>> '{ruleset,id}', 'legacy')=:ruleset)
            """;
    private final AgentStore store;
    private final JdbcClient jdbc;

    AdminQueries(AgentStore store, JdbcClient jdbc) {
        this.store = store;
        this.jdbc = jdbc;
    }

    record Scope(int horizon, String cohort, String source, String ruleset, long offset) {}

    long storageBytes() {
        return jdbc.sql("""
                SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint FROM pg_class c
                JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relkind IN ('r', 'm')
                """).query(Long.class).single();
    }

    List<Map<String, Object>> deliveries(String eventId) {
        return deliveriesByEvent(List.of(eventId)).getOrDefault(eventId, List.of());
    }

    /** All deliveries for a page of events in one query, instead of one per message. */
    Map<String, List<Map<String, Object>>> deliveriesByEvent(List<String> eventIds) {
        if (eventIds.isEmpty()) return Map.of();
        var rows = jdbc.sql("""
                SELECT event_id, channel, chunk_index, status, message_id, attempts, last_error, updated_at
                FROM deliveries WHERE event_id = ANY(CAST(:ids AS text[])) ORDER BY event_id, channel, chunk_index
                """).param("ids", eventIds.toArray(String[]::new)).query().listOfRows();
        var grouped = new java.util.LinkedHashMap<String, List<Map<String, Object>>>();
        for (var row : rows) {
            String eventId = String.valueOf(row.remove("event_id"));
            grouped.computeIfAbsent(eventId, ignored -> new java.util.ArrayList<>()).add(row);
        }
        return grouped;
    }

    List<JsonNode> candidates(String status, String search, int limit) {
        var patterns = terms(search);
        // MATERIALIZED keeps the LIMIT before any jsonb work, so only the page is cast.
        var spec = jdbc.sql("""
                WITH latest AS MATERIALIZED (
                    SELECT event_id, status, payload, base_score, weighted_score, reason_codes, trade_date, filed,
                        created_at, updated_at FROM candidates
                    WHERE (:status = '' OR status = :status) AND (""" + searchClause(CANDIDATE_SEARCH, patterns) + """
                    ) ORDER BY COALESCE(NULLIF(filed, ''), substr(created_at, 1, 10)) DESC, trade_date DESC,
                        created_at DESC, event_id DESC LIMIT :limit
                )
                SELECT jsonb_build_object('event_id', event_id, 'ticker', payload::jsonb -> 'ticker',
                    'issuer_name', payload::jsonb -> 'issuer_name', 'kind', payload::jsonb -> 'kind', 'status', status,
                    'base_score', base_score, 'weighted_score', weighted_score,
                    'reason_codes', reason_codes::jsonb, 'reasons', payload::jsonb -> 'reasons',
                    'trade_date', trade_date, 'filed', filed, 'created_at', created_at, 'updated_at', updated_at,
                    'sec_url', payload::jsonb -> 'sec_url')::text
                FROM latest
                ORDER BY COALESCE(NULLIF(filed, ''), substr(created_at, 1, 10)) DESC, trade_date DESC,
                    created_at DESC, event_id DESC
                """)
                .param("status", status).param("limit", limit);
        bindTerms(spec, patterns);
        return spec.query(String.class).list().stream().map(store::tree).toList();
    }

    List<JsonNode> messages(String query, int limit) {
        var patterns = terms(query);
        var spec = jdbc.sql("""
                WITH latest AS MATERIALIZED (
                    SELECT event_id, status, payload, generated_at FROM signals
                    WHERE (""" + searchClause(SIGNAL_SEARCH, patterns) + """
                    ) ORDER BY generated_at DESC, event_id LIMIT :limit
                )
                SELECT (payload::jsonb || jsonb_build_object('status', status))::text
                FROM latest ORDER BY generated_at DESC, event_id
                """).param("limit", limit);
        bindTerms(spec, patterns);
        return spec.query(String.class).list().stream().map(store::tree).toList();
    }

    private static String searchClause(String expression, List<String> patterns) {
        if (patterns.isEmpty()) return "TRUE";
        var clauses = new java.util.ArrayList<String>();
        for (int index = 0; index < patterns.size(); index++) {
            clauses.add(expression + " ILIKE :term" + index + " ESCAPE '!'");
        }
        return String.join(" AND ", clauses);
    }

    private static void bindTerms(JdbcClient.StatementSpec spec, List<String> patterns) {
        for (int index = 0; index < patterns.size(); index++) {
            spec.param("term" + index, patterns.get(index));
        }
    }

    private static List<String> terms(String query) {
        return java.util.Arrays.stream(query.split("\\s+")).filter(term -> !term.isEmpty())
                .map(term -> "%" + term.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%")
                .toList();
    }

    Map<String, Object> summary(Scope scope) {
        return evaluation("""
                SELECT count(*) AS total, count(e.excess_pct) AS comparable, avg(e.return_pct) AS "avgReturn",
                    avg(e.excess_pct) AS "avgExcess"
                """ + EVALUATION_SCOPE, scope).query().singleRow();
    }

    List<JsonNode> evaluations(Scope scope, int limit) {
        return evaluation("""
                SELECT (jsonb_build_object('eventId', e.event_id, 'ticker', e.ticker, 'horizon', e.horizon,
                    'entryDate', e.entry_date, 'entryPrice', e.entry_price, 'returnPct', e.return_pct,
                    'spyReturnPct', e.spy_return_pct, 'excessPct', e.excess_pct, 'source', e.source,
                    'evaluatedAt', e.evaluated_at, 'status', CASE WHEN s.status IN ('alert', 'watchlist') THEN s.status END)
                    || jsonb_strip_nulls(jsonb_build_object('filingDate', NULLIF(e.filing_date, ''),
                    'rulesetId', s.payload::jsonb #>> '{ruleset,id}')))::text
                """ + EVALUATION_SCOPE + " ORDER BY e.evaluated_at DESC, e.event_id, e.horizon LIMIT :limit OFFSET :offset", scope)
                .param("limit", limit).param("offset", scope.offset()).query(String.class).list().stream().map(store::tree).toList();
    }

    private JdbcClient.StatementSpec evaluation(String statement, Scope scope) {
        return jdbc.sql(statement).param("horizon", scope.horizon()).param("cohort", scope.cohort())
                .param("source", scope.source()).param("ruleset", scope.ruleset());
    }

    Map<String, Integer> counts(String table) {
        String sql = switch (table) {
            case "candidates" -> "SELECT status, count(*) FROM candidates GROUP BY status";
            case "signals" -> "SELECT status, count(*) FROM signals GROUP BY status";
            case "decisions" -> "SELECT stage || ':' || action, count(*) FROM agent_decisions GROUP BY stage, action";
            case "deliveries" -> "SELECT status, count(*) FROM deliveries GROUP BY status";
            default -> throw new IllegalArgumentException("Unsupported status source");
        };
        var result = new java.util.HashMap<String, Integer>();
        store.jdbc().query(sql, row -> {
            result.put(row.getString(1), row.getInt(2));
        });
        return result;
    }
}
