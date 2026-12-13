package org.outsiders.agent.runtime;

import tools.jackson.core.JacksonException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JavaType;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.outsiders.agent.edgar.SecClient.Filing;
import org.outsiders.agent.rules.DetectionRules;
import org.outsiders.agent.rules.Purchase;
import org.outsiders.agent.rules.Signal;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
@RegisterReflectionForBinding({
        AgentStore.Correlation.class, AgentStore.Weight.class,
        HistoricalCapture.Plan.class, FilingProcessor.DocumentOutcome.class, Research.News.class,
        SignalMemory.Similar.class, Signal.class, Purchase.class,
        tools.jackson.databind.PropertyNamingStrategies.SnakeCaseStrategy.class
})
public class AgentStore {
    record PendingFiling(Filing filing, List<Purchase> purchases) {}
    record Correlation(String key, String issuerKey, int lastCount, double lastTotal, String lastEventId, String expiresAt) {}
    record Candidate(ObjectNode event, int baseScore, int weightedScore, List<String> codes, Correlation correlation,
                     boolean send) {
        String id() {
            return event.path("event_id").asText();
        }
    }
    record Audit(String stage, String action, String priority, int confidence, String rationale, String model,
                 boolean fallback, JsonNode input, JsonNode output) {}
    record Claim(String eventId, String token, boolean send, int attempts, JsonNode payload, List<String> chunks) {}
    record Weight(String code, double value, int samples, String updatedAt) {}

    private static final TypeReference<List<Purchase>> PURCHASES = new TypeReference<>() {};
    private static final TypeReference<List<String>> STRINGS = new TypeReference<>() {};

    private final JdbcTemplate sql;
    private final JdbcClient named;
    private final ObjectMapper json;

    AgentStore(JdbcTemplate sql, JdbcClient named, ObjectMapper json) {
        this.sql = sql;
        this.named = named;
        this.json = json;
    }

    public String state(String key) {
        return named.sql("SELECT payload FROM app_state WHERE state_key = :key")
                .param("key", key).query(String.class).optional().orElse(null);
    }

    public void writeState(String key, String payload) {
        sql.update("""
                INSERT INTO app_state(state_key, payload, updated_at) VALUES (?, ?, ?)
                ON CONFLICT (state_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at
                """, key, payload, AgentSettings.now());
    }

    void queue(List<Filing> filings) {
        sql.update("""
                INSERT INTO live_filings (accession, cik, filed, form)
                SELECT f.accession, f.cik, f.filed, f.form
                  FROM jsonb_to_recordset(?::jsonb) f(accession TEXT, cik TEXT, filed TEXT, form TEXT)
                 WHERE NOT EXISTS (SELECT 1 FROM seen_filings s WHERE s.accession = f.accession)
                ON CONFLICT (accession) DO NOTHING
                """, encode(filings));
    }

    List<PendingFiling> pendingFilings(int limit) {
        return sql.query("""
                SELECT accession, cik, filed, form, downloaded_purchases
                  FROM live_filings f
                 WHERE next_attempt_at <= now()
                   AND NOT EXISTS (SELECT 1 FROM seen_filings s WHERE s.accession = f.accession)
                 ORDER BY filed, accession LIMIT ?
                """, (r, i) -> new PendingFiling(new Filing(r.getString("form"), r.getString("accession"),
                r.getString("cik"), r.getString("filed"), ""), decode(r.getString("downloaded_purchases"), PURCHASES)), limit);
    }

    void stage(String accession, List<Purchase> purchases) {
        sql.update("""
                UPDATE live_filings SET downloaded_purchases = ?::jsonb, attempts = 0, last_error_code = NULL
                WHERE accession = ? AND downloaded_purchases IS NULL
                """, encode(purchases), accession);
    }

    void defer(String accession, String code) {
        sql.update("""
                UPDATE live_filings SET attempts = attempts + 1, last_error_code = ?,
                    next_attempt_at = now() + interval '1 minute' * power(2, LEAST(attempts, 6))
                WHERE accession = ?
                """, code, accession);
    }

    boolean lockFiling(String accession) {
        return named.sql("SELECT accession FROM live_filings WHERE accession = :id FOR UPDATE")
                .param("id", accession).query(String.class).optional().isPresent();
    }

    void completeFiling(Filing filing) {
        sql.update("""
                INSERT INTO seen_filings (accession, form_type, filed, processed_at)
                VALUES (?, ?, ?, ?) ON CONFLICT (accession) DO NOTHING
                """, filing.accession(), filing.form(), filing.filed(), AgentSettings.now());
        sql.update("DELETE FROM live_filings WHERE accession = ?", filing.accession());
    }

    int insertPurchases(List<Purchase> purchases) {
        int inserted = 0;
        String now = AgentSettings.now();
        for (var row : purchases) {
            String id = purchaseId(row);
            String ownership = row.ownership() == null ? null : encode(row.ownership());
            int count = sql.update("""
                    INSERT INTO purchases (id, accession, filed, issuer_cik, issuer_name, ticker, owner_cik, owner_name,
                        role, officer_title, is_director, is_officer, is_ten_percent, trade_date, code, shares, price,
                        acquired_disposed, shares_after, plan_10b5_1, market, value, stake_change_pct, created_at, ownership_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
                    ON CONFLICT (id) DO NOTHING
                    """, id, row.accession(), row.filed(), row.issuerCik(), row.issuerName(), row.ticker(), row.ownerCik(),
                    row.ownerName(), row.role(), row.officerTitle(), row.isDirector() ? 1 : 0, row.isOfficer() ? 1 : 0,
                    row.isTenPercent() ? 1 : 0, row.tradeDate(), row.code(), row.shares(), row.price(), row.acquiredDisposed(),
                    row.sharesAfter(), row.plan10b51() ? 1 : 0, row.market(), row.value(), row.stakeChangePct(), now, ownership);
            inserted += count;
            if (count == 0 && (ownership != null || !row.filed().isEmpty())) {
                sql.update("""
                        UPDATE purchases SET ownership_json = COALESCE(ownership_json, ?::jsonb),
                            filed = COALESCE(NULLIF(filed, ''), ?)
                        WHERE id = ? AND ((ownership_json IS NULL AND ?::jsonb IS NOT NULL) OR (filed = '' AND ? <> ''))
                        """, ownership, row.filed(), id, ownership, row.filed());
            }
        }
        return inserted;
    }

    Map<String, DetectionRules.CorrelationState> correlation(Purchase purchase) {
        var result = new HashMap<String, DetectionRules.CorrelationState>();
        sql.query("SELECT state_key, last_count, expires_at FROM correlation_state WHERE state_key IN (?, ?)",
                row -> {
                    try {
                        result.put(row.getString("state_key"), new DetectionRules.CorrelationState(
                                row.getInt("last_count"), Instant.parse(row.getString("expires_at"))));
                    } catch (DateTimeParseException invalidLegacyExpiry) {
                        // Invalid legacy timestamps are expired.
                    }
                }, "cluster:" + purchase.issuerKey(), purchase.singleStateKey());
        return result;
    }

    Optional<JsonNode> priorEvent(String id) {
        return named.sql("""
                SELECT payload FROM signals WHERE event_id = :id UNION ALL
                SELECT payload FROM candidates WHERE event_id = :id LIMIT 1
                """).param("id", id).query(String.class).optional().map(this::tree);
    }

    boolean candidate(DetectionRules.Decision detection, Purchase purchase, int weighted, boolean send) {
        var event = detection.signal();
        var update = new Correlation(detection.stateKey(), purchase.issuerKey(), detection.state().count(),
                detection.total(), event.eventId(), AgentSettings.timestamp(detection.state().expiresAt()));
        String now = AgentSettings.now();
        return sql.update("""
                INSERT INTO candidates (event_id, payload, base_score, weighted_score, reason_codes, accession,
                    trade_date, filed, created_at, status, updated_at, correlation_update, delivery_policy)
                SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?::jsonb, ?
                WHERE NOT EXISTS (SELECT 1 FROM signals WHERE event_id = ?)
                ON CONFLICT (event_id) DO NOTHING
                """, event.eventId(), encode(event), event.score(), weighted, encode(event.reasonCodes()), event.accession(),
                purchase.tradeDate(), purchase.filed(), now, now, encode(update), send ? "send" : "skip", event.eventId()) > 0;
    }

    List<Candidate> candidates(String filed, int limit) {
        return sql.query("""
                SELECT payload, base_score, weighted_score, reason_codes, correlation_update, delivery_policy
                  FROM candidates WHERE status IN ('pending', 'selected') AND (? = '' OR filed = ?)
                    AND (payload::jsonb ->> 'synthetic') IS DISTINCT FROM 'true'
                 ORDER BY weighted_score DESC, created_at, event_id LIMIT ?
                """, (r, n) -> new Candidate((ObjectNode) tree(r.getString("payload")), r.getInt("base_score"),
                r.getInt("weighted_score"), textList(r.getString("reason_codes")),
                decode(r.getString("correlation_update"), Correlation.class), !"skip".equals(r.getString("delivery_policy"))),
                filed, filed, limit);
    }

    void scoreCandidate(String id, int score) {
        sql.update("UPDATE candidates SET weighted_score = ? WHERE event_id = ? AND status IN ('pending', 'selected')",
                score, id);
    }

    @Transactional
    public boolean finalizeCandidate(Candidate candidate, String status, ObjectNode event, List<Audit> audits,
                                     List<String> chunks) {
        String now = AgentSettings.now();
        if (sql.update("""
                UPDATE candidates SET status = ?, updated_at = ? WHERE event_id = ? AND status IN ('pending', 'selected')
                """, status, now, candidate.id()) == 0) {
            return false;
        }
        for (var audit : audits) {
            sql.update("""
                    INSERT INTO agent_decisions(decision_id, event_id, stage, action, priority, confidence, rationale,
                        model, prompt_version, fallback, input_summary, output, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent-v1', ?, ?, ?, ?)
                    """, UUID.randomUUID().toString(), candidate.id(), audit.stage(), audit.action(), audit.priority(),
                    audit.confidence(), audit.rationale(), audit.model(), audit.fallback() ? 1 : 0,
                    encode(audit.input()), encode(audit.output()), now);
        }
        writeCorrelation(candidate.correlation() == null ? fallbackCorrelation(candidate) : candidate.correlation(), now);
        boolean published = "alert".equals(status) || "watchlist".equals(status);
        if (published) {
            event.put("status", status);
            boolean inserted = sql.update("""
                    INSERT INTO signals (event_id, kind, ticker, issuer_cik, issuer_name, window_days, insider_count,
                        total_value, score, priority, title, summary, generated_at, payload, status, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (event_id) DO NOTHING
                    """, candidate.id(), event.path("kind").asText(), event.path("ticker").asText(),
                    event.path("issuer_cik").asText(), event.path("issuer_name").asText(), event.path("window_days").asInt(),
                    event.path("insider_count").asInt(), event.path("total_value").asDouble(), event.path("score").asInt(),
                    event.path("priority").asText(), event.path("title").asText(), event.path("summary").asText(),
                    event.path("generated_at").asText(), encode(event), status, now) > 0;
            if (inserted && "alert".equals(status)) {
                sql.update("INSERT INTO delivery_outbox(event_id, send, chunks) VALUES (?, ?, ?::jsonb)", candidate.id(),
                        candidate.send(), chunks == null ? null : encode(chunks));
            }
            return inserted;
        }
        return false;
    }

    private void writeCorrelation(Correlation correlation, String now) {
        sql.update("""
                INSERT INTO correlation_state (state_key, issuer_key, last_count, last_total, last_event_id,
                    last_published_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (state_key) DO UPDATE SET issuer_key = EXCLUDED.issuer_key,
                    last_count = EXCLUDED.last_count, last_total = EXCLUDED.last_total,
                    last_event_id = EXCLUDED.last_event_id, last_published_at = EXCLUDED.last_published_at,
                    expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at
                """, correlation.key(), correlation.issuerKey(), correlation.lastCount(), correlation.lastTotal(),
                correlation.lastEventId(), now, correlation.expiresAt(), now);
    }

    private Correlation fallbackCorrelation(Candidate candidate) {
        var event = candidate.event();
        String cik = event.path("issuer_cik").asText().strip();
        String issuer = cik.isEmpty() ? "name:" + event.path("issuer_name").asText().strip().toLowerCase(java.util.Locale.ROOT)
                : "cik:" + cik;
        String buyer = event.path("members").path(0).path("ownerCik").asText().strip();
        if (buyer.isEmpty()) {
            buyer = "name:" + event.path("trigger_owner_name").asText().strip().toLowerCase(java.util.Locale.ROOT);
        }
        String key = "cluster_usa".equals(event.path("kind").asText()) ? "cluster:" + issuer : "single:" + issuer + ":" + buyer;
        Instant generated;
        try {
            generated = Instant.parse(event.path("generated_at").asText());
        } catch (DateTimeParseException invalidLegacyDate) {
            generated = Instant.now();
        }
        int expiry = event.path("ruleset").path("settings").path("expireDays").asInt(10);
        return new Correlation(key, issuer, event.path("insider_count").asInt(), event.path("total_value").asDouble(),
                candidate.id(), AgentSettings.timestamp(generated.plus(java.time.Duration.ofDays(expiry))));
    }

    Optional<Claim> claim(String eventId) {
        String token = UUID.randomUUID().toString();
        return named.sql("""
                WITH due AS (SELECT event_id FROM delivery_outbox WHERE completed_at IS NULL
                    AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until <= now())
                    AND (:id = '' OR event_id = :id)
                    AND EXISTS (SELECT 1 FROM signals s WHERE s.event_id = delivery_outbox.event_id AND s.synthetic = 0)
                    ORDER BY next_attempt_at, event_id LIMIT 1 FOR UPDATE SKIP LOCKED)
                UPDATE delivery_outbox q SET lease_token = :token, lease_until = now() + interval '15 minutes',
                    attempts = q.attempts + 1 FROM due, signals s
                WHERE q.event_id = due.event_id AND s.event_id = due.event_id
                RETURNING q.event_id, s.payload, q.send, q.attempts, q.chunks
                """).param("token", token).param("id", eventId).query((row, n) -> new Claim(row.getString("event_id"), token,
                row.getBoolean("send"), row.getInt("attempts"), tree(row.getString("payload")),
                decode(row.getString("chunks"), STRINGS))).optional();
    }

    List<Integer> sentChunks(String eventId) {
        return sql.queryForList("""
                SELECT chunk_index FROM deliveries WHERE event_id = ? AND channel = 'telegram' AND status IN ('sent', 'mock')
                """, Integer.class, eventId);
    }

    void recordChunk(String eventId, int index, String status, String messageId, String error) {
        sql.update("""
                INSERT INTO deliveries (event_id, channel, chunk_index, status, message_id, attempts, last_error, updated_at)
                VALUES (?, 'telegram', ?, ?, ?, 1, ?, ?)
                ON CONFLICT (event_id, channel, chunk_index) DO UPDATE SET status = EXCLUDED.status,
                    message_id = COALESCE(EXCLUDED.message_id, deliveries.message_id), attempts = deliveries.attempts + 1,
                    last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at
                WHERE deliveries.status NOT IN ('sent', 'mock')
                """, eventId, index, status, messageId, error, AgentSettings.now());
    }

    void finish(Claim claim, boolean failed) {
        Long delay = failed && claim.attempts() < 8 ? Math.min(3600L, 15L << (claim.attempts() - 1)) : null;
        sql.update("""
                UPDATE delivery_outbox SET completed_at = CASE WHEN ?::bigint IS NULL THEN now() END,
                    next_attempt_at = COALESCE(now() + interval '1 second' * ?::bigint, next_attempt_at),
                    lease_token = NULL, lease_until = NULL, last_error = ?
                WHERE event_id = ? AND lease_token = ?
                """, delay, delay, failed ? "delivery_attempt_failed" : null, claim.eventId(), claim.token());
    }

    List<Weight> weights() {
        return sql.query("SELECT * FROM weights ORDER BY code", (r, n) ->
                new Weight(r.getString("code"), r.getDouble("value"), r.getInt("samples"), r.getString("updated_at")));
    }

    void saveNews(String eventId, List<Research.News> items) {
        for (var item : items) {
            sql.update("""
                    INSERT INTO news_items(event_id, title, url, source, published_at, relevance, reason, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id, url) DO NOTHING
                    """, eventId, item.title(), item.url(), item.source(), item.publishedDate(), item.relevance(),
                    item.reason(), AgentSettings.now());
        }
    }

    JdbcTemplate jdbc() {
        return sql;
    }

    String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JacksonException error) {
            throw new IllegalArgumentException("Could not serialize agent state", error);
        }
    }

    JsonNode tree(String value) {
        return decode(value, JsonNode.class);
    }

    List<String> textList(String value) {
        try {
            var list = decode(value, STRINGS);
            return list == null ? List.of() : list;
        } catch (IllegalArgumentException legacy) {
            return List.of();
        }
    }

    <T> T decode(String value, Class<T> type) {
        return decode(value, json.getTypeFactory().constructType(type));
    }

    private <T> T decode(String value, TypeReference<T> type) {
        return decode(value, json.getTypeFactory().constructType(type));
    }

    private <T> T decode(String value, JavaType type) {
        if (value == null) {
            return null;
        }
        try {
            return json.readValue(value, type);
        } catch (JacksonException error) {
            throw new IllegalArgumentException("Invalid persisted agent JSON", error);
        }
    }

    static String purchaseId(Purchase purchase) {
        return hash(String.join("|", purchase.accession(), purchase.ownerCik(), purchase.tradeDate(), purchase.code(),
                number(purchase.shares()), number(purchase.price()), number(purchase.sharesAfter())));
    }

    static String hash(String material) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(material.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest, 0, 16);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-1 is required for existing storage IDs", impossible);
        }
    }

    private static String number(double value) {
        if (!Double.isFinite(value)) {
            return Double.toString(value);
        }
        var decimal = BigDecimal.valueOf(value).stripTrailingZeros();
        double absolute = Math.abs(value);
        return absolute == 0 || absolute >= 1e-6 && absolute < 1e21
                ? decimal.toPlainString() : decimal.toString().replace('E', 'e');
    }
}
