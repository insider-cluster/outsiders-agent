package org.outsiders.agent.runtime;

import tools.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
class AdminQueries {
    private static final String SIGNAL_TEXT = """
            concat_ws(' ', p->>'ticker', p->>'issuer_name', p->>'kind', p->>'title', p->>'summary', p->>'explanation',
                p->>'news', p->>'similar', p->>'priority', p->>'accession', p->>'sec_url', event_id, status)
            """;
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
        return jdbc.sql("""
                SELECT channel, chunk_index, status, message_id, attempts, last_error, updated_at FROM deliveries
                 WHERE event_id = :id ORDER BY channel, chunk_index
                """).param("id", eventId).query().listOfRows();
    }

    List<JsonNode> candidates(String status, String search, int limit) {
        return jdbc.sql("""
                SELECT jsonb_build_object('event_id', event_id, 'ticker', p->'ticker', 'issuer_name', p->'issuer_name',
                    'kind', p->'kind', 'status', status, 'base_score', base_score, 'weighted_score', weighted_score,
                    'reason_codes', reason_codes::jsonb, 'reasons', p->'reasons', 'trade_date', trade_date, 'filed', filed,
                    'created_at', created_at, 'updated_at', updated_at, 'sec_url', p->'sec_url')::text
                FROM (SELECT *, payload::jsonb AS p FROM candidates) c
                WHERE (:status = '' OR status = :status) AND NOT EXISTS (
                    SELECT 1 FROM unnest(CAST(:terms AS text[])) term
                    WHERE concat_ws(' ',
                """ + SIGNAL_TEXT + """
                    , p->>'reasons', p->>'members', reason_codes) NOT ILIKE term ESCAPE '!')
                ORDER BY COALESCE(NULLIF(filed, ''), substr(created_at, 1, 10)) DESC, trade_date DESC,
                    created_at DESC, event_id DESC LIMIT :limit
                """)
                .param("status", status).param("terms", terms(search)).param("limit", limit)
                .query(String.class).list().stream().map(store::tree).toList();
    }

    List<JsonNode> messages(String query, int limit) {
        return jdbc.sql("""
                SELECT (p || jsonb_build_object('status', status))::text
                FROM (SELECT *, payload::jsonb AS p FROM signals) s
                WHERE NOT EXISTS (SELECT 1 FROM unnest(CAST(:terms AS text[])) term WHERE
                """ + SIGNAL_TEXT + " NOT ILIKE term ESCAPE '!') ORDER BY generated_at DESC, event_id LIMIT :limit")
                .param("terms", terms(query)).param("limit", limit).query(String.class).list().stream().map(store::tree).toList();
    }

    private static String[] terms(String query) {
        return java.util.Arrays.stream(query.split("\\s+")).filter(term -> !term.isEmpty())
                .map(term -> "%" + term.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%")
                .toArray(String[]::new);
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
