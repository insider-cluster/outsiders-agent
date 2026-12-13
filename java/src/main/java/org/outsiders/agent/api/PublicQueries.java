package org.outsiders.agent.api;

import com.fasterxml.jackson.annotation.JsonProperty;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Optional;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
@RegisterReflectionForBinding({PublicQueries.Decision.class, PublicQueries.Weight.class})
class PublicQueries {
    private static final String SIGNALS = """
            SELECT s.payload, s.status,
                EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = s.event_id
                        AND d.channel = 'telegram' AND d.status IN ('sent', 'mock')) AS delivered
              FROM signals s
            """;
    private static final String VALID_EVAL = """
            e.horizon IN (20, 40, 60) AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
            """;

    private final JdbcClient jdbc;
    private final ObjectMapper json;

    PublicQueries(JdbcClient jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    List<ObjectNode> signals(int limit, String ticker, String kind) {
        return jdbc.sql(SIGNALS + """
                WHERE (:ticker = '' OR upper(s.ticker) = upper(:ticker)) AND (:kind = '' OR s.kind = :kind)
                ORDER BY s.generated_at DESC, s.event_id LIMIT :limit
                """)
                .param("ticker", ticker).param("kind", kind).param("limit", limit)
                .query(this::mapSignal).list();
    }

    Optional<ObjectNode> signal(String eventId) {
        return jdbc.sql(SIGNALS + "WHERE s.event_id = :id")
                .param("id", eventId).query(this::mapSignal).optional();
    }

    List<ObjectNode> evaluationsForSignal(String eventId) {
        return jdbc.sql("SELECT e.* FROM evals e WHERE e.event_id = :id AND " + VALID_EVAL + "ORDER BY e.horizon ASC")
                .param("id", eventId).query(this::evaluation).list();
    }

    List<ObjectNode> evaluations(int limit) {
        return jdbc.sql("""
                SELECT e.*, s.status AS signal_status, s.payload::jsonb #>> '{ruleset,id}' AS ruleset_id
                FROM evals e LEFT JOIN signals s ON s.event_id = e.event_id WHERE
                """ + VALID_EVAL + "ORDER BY e.evaluated_at DESC, e.event_id ASC, e.horizon ASC LIMIT :limit")
                .param("limit", limit).query((row, number) -> {
                    var result = evaluation(row, number);
                    String status = row.getString("signal_status");
                    result.put("status", "alert".equals(status) || "watchlist".equals(status) ? status : null);
                    putNonEmpty(result, "rulesetId", row.getString("ruleset_id"));
                    return result;
                }).list();
    }

    private ObjectNode mapSignal(ResultSet row, int number) throws SQLException {
        try {
            var payload = (ObjectNode) json.readTree(row.getString("payload"));
            payload.put("priority", priority(payload.path("priority").asText("")));
            payload.put("status", "watchlist".equals(row.getString("status")) ? "watchlist" : "alert");
            payload.put("delivered", row.getBoolean("delivered"));
            return payload;
        } catch (JacksonException error) {
            throw new SQLException("Invalid stored signal payload", error);
        }
    }

    private ObjectNode evaluation(ResultSet row, int number) throws SQLException {
        var result = json.createObjectNode();
        putNonEmpty(result, "filingDate", row.getString("filing_date"));
        result.put("eventId", row.getString("event_id"));
        result.put("ticker", row.getString("ticker"));
        result.put("horizon", row.getInt("horizon"));
        result.put("entryDate", row.getString("entry_date"));
        result.put("entryPrice", row.getDouble("entry_price"));
        result.put("returnPct", row.getObject("return_pct", Double.class));
        result.put("spyReturnPct", row.getObject("spy_return_pct", Double.class));
        result.put("excessPct", row.getObject("excess_pct", Double.class));
        result.put("source", row.getString("source"));
        result.put("evaluatedAt", row.getString("evaluated_at"));
        return result;
    }

    record Decision(String decisionId, String eventId, String stage, String action, String priority,
                    int confidence, String rationale, String model, String promptVersion, boolean fallback,
                    String createdAt, String ticker, String secUrl) {}

    List<Decision> decisions(int limit, String action, String stage) {
        return jdbc.sql("""
                SELECT decision_id, event_id, stage, action, priority, confidence, rationale, model,
                       prompt_version, fallback, created_at, input_summary
                  FROM agent_decisions
                 WHERE (:action = '' OR action = :action) AND (:stage = '' OR stage = :stage)
                 ORDER BY created_at DESC, decision_id DESC LIMIT :limit
                """).param("action", action).param("stage", stage).param("limit", limit)
                .query((row, number) -> {
                    String decisionStage = row.getString("stage");
                    String decisionAction = row.getString("action");
                    String rationale = "final".equals(decisionStage) && "rejected".equals(decisionAction)
                            ? "Decision not available" : row.getString("rationale");
                    var input = decisionInput(row.getString("input_summary"));
                    return new Decision(row.getString("decision_id"), row.getString("event_id"), decisionStage,
                            decisionAction, priority(row.getString("priority")), row.getInt("confidence"), rationale,
                            row.getString("model"), row.getString("prompt_version"), row.getInt("fallback") == 1,
                            row.getString("created_at"), decisionText(input.path("ticker")),
                            decisionText(input.path("sec_url")));
                }).list();
    }

    private JsonNode decisionInput(String value) {
        try {
            return json.readTree(value);
        } catch (JacksonException invalidLegacyJson) {
            return json.missingNode();
        }
    }

    private static String decisionText(JsonNode value) {
        if (value.isMissingNode() || value.isNull()) {
            return "";
        }
        return value.isObject() ? "[object Object]" : value.asText();
    }

    record Weight(String code, double value, int samples, @JsonProperty("updated_at") String updatedAt) {}

    List<Weight> weights() {
        return jdbc.sql("SELECT code, value, samples, updated_at FROM weights ORDER BY code ASC")
                .query((row, number) -> new Weight(row.getString("code"), row.getDouble("value"),
                        row.getInt("samples"), row.getString("updated_at"))).list();
    }

    private static void putNonEmpty(ObjectNode object, String key, String value) {
        if (value != null && !value.isEmpty()) {
            object.put(key, value);
        }
    }

    private static String priority(String legacy) {
        return switch (legacy) {
            case "ALTA" -> "HIGH";
            case "MEDIA" -> "MEDIUM";
            case "BASSA" -> "LOW";
            default -> legacy;
        };
    }
}
