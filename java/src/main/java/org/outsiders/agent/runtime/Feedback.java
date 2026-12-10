package org.outsiders.agent.runtime;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("agent")
public class Feedback {
    private record Evaluation(String eventId, double excess, List<String> codes) {}

    private final AgentStore store;
    private final AgentSettings settings;

    Feedback(AgentStore store, AgentSettings settings) {
        this.store = store;
        this.settings = settings;
    }

    Map<String, AgentStore.Weight> index() {
        return store.weights().stream().collect(Collectors.toMap(AgentStore.Weight::code, Function.identity()));
    }

    int score(int score, List<String> codes, Map<String, AgentStore.Weight> weights) {
        int minimum = settings.integer("AGENT_FEEDBACK_MIN_SAMPLES", settings.mock() ? 1 : 5);
        double average = codes.stream().map(weights::get)
                .mapToDouble(weight -> weight == null || weight.samples() < minimum ? 1 : clamp(weight.value()))
                .average().orElse(1);
        return (int) Math.max(0, Math.min(100, Math.round(score * clamp(average))));
    }

    @Transactional
    public Map<String, ?> apply(int horizon) {
        if (!Set.of(20, 40, 60).contains(horizon)) {
            throw new IllegalArgumentException("Invalid evaluation horizon");
        }
        var sql = store.jdbc();
        boolean enabled = settings.flag("AGENT_FEEDBACK_ENABLED", true);
        int applied = 0;
        var updated = new HashSet<String>();
        if (enabled) {
            var evaluations = sql.query("""
                    SELECT e.event_id, e.excess_pct, COALESCE(c.reason_codes, s.payload::jsonb ->> 'reason_codes') AS codes
                    FROM evals e JOIN signals s ON s.event_id = e.event_id
                    LEFT JOIN candidates c ON c.event_id = e.event_id
                    WHERE e.horizon = ? AND e.excess_pct IS NOT NULL AND s.status IN ('alert', 'watchlist')
                       AND (e.source <> 'yahoo' OR e.filing_date IS NOT NULL)
                       AND NOT EXISTS (SELECT 1 FROM feedback_applied f WHERE f.event_id=e.event_id AND f.horizon=e.horizon)
                    ORDER BY e.evaluated_at, e.event_id
                    """, (r, n) -> new Evaluation(r.getString("event_id"), r.getDouble("excess_pct"),
                    store.textList(r.getString("codes"))), horizon);
            // Acquire all touched weight locks in a single fixed order before processing evaluations.
            sql.queryForList("SELECT code FROM weights ORDER BY code FOR UPDATE", String.class);
            String now = AgentSettings.now();
            for (var evaluation : evaluations) {
                if (sql.update("""
                        INSERT INTO feedback_applied (event_id, horizon, applied_at) VALUES (?, ?, ?)
                        ON CONFLICT (event_id, horizon) DO NOTHING
                        """, evaluation.eventId(), horizon, now) == 0) {
                    continue;
                }
                applied++;
                double delta = Math.max(-1, Math.min(1, evaluation.excess() * 10))
                        * settings.decimal("AGENT_LEARNING_RATE", 0.05);
                for (String code : evaluation.codes().stream().distinct().sorted().toList()) {
                    var weight = sql.query("SELECT value FROM weights WHERE code = ?", (r, n) -> r.getDouble(1), code);
                    if (weight.isEmpty()) {
                        continue;
                    }
                    double previous = weight.getFirst();
                    double next = Math.round(clamp(previous + delta) * 1_000_000) / 1_000_000.0;
                    sql.update("UPDATE weights SET value = ?, samples = samples + 1, updated_at = ? WHERE code = ?",
                            next, now, code);
                    sql.update("""
                            INSERT INTO weight_history(code, old_value, new_value, event_id, horizon, excess_pct, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                            """, code, previous, next, evaluation.eventId(), horizon, evaluation.excess(), now);
                    updated.add(code);
                }
            }
        }
        var weights = store.weights().stream().map(row -> Map.of("code", row.code(), "value", row.value(),
                "samples", row.samples(), "updated_at", row.updatedAt())).toList();
        return Map.of("applied", applied, "updated_codes", updated.size(), "horizon", horizon, "disabled", !enabled,
                "weights", weights, "generated_at", AgentSettings.now());
    }

    private double clamp(double value) {
        return Math.max(settings.decimal("AGENT_WEIGHT_MIN", 0.5), Math.min(settings.decimal("AGENT_WEIGHT_MAX", 2), value));
    }
}
