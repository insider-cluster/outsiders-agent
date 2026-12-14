package org.outsiders.agent.runtime;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Pattern;
import java.util.List;
import java.util.Map;
import org.outsiders.agent.comparison.PurchaseHistory;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

@RestController
@RequestMapping("/api/admin")
class AdminController {
    private final AgentSettings settings;
    private final AgentStatus status;
    private final HistoricalCapture capture;
    private final AdminQueries queries;
    private final PurchaseHistory history;
    private final ObjectMapper json;

    AdminController(AgentSettings settings, AgentStatus status, HistoricalCapture capture,
                    AdminQueries queries, PurchaseHistory history, ObjectMapper json) {
        this.settings = settings;
        this.status = status;
        this.capture = capture;
        this.queries = queries;
        this.history = history;
        this.json = json;
    }

    @GetMapping("/overview")
    ObjectNode overview() {
        var result = status.overview(true);
        var counts = result.putObject("counts");
        for (String table : List.of("candidates", "signals", "decisions", "deliveries")) {
            counts.set(table, json.valueToTree(queries.counts(table)));
        }
        result.set("recent_purchases", json.valueToTree(history.recent("", 100)));
        result.set("capture", capture.status());
        result.put("storage_bytes", queries.storageBytes());
        var config = settings.admin();
        var thresholds = result.putObject("thresholds").put("capture_max_days", config.maxDays())
                .put("capture_default_documents_per_day", config.defaultDocumentsPerDay())
                .put("capture_max_documents_per_day", config.maxDocumentsPerDay());
        thresholds.set("rules", result.path("rules"));
        thresholds.set("agent", json.valueToTree(settings.agent()));
        var diagnostics = result.putObject("diagnostics");
        var items = diagnostics.putArray("items");
        var snapshot = result.path("jobs");
        if (snapshot.hasNonNull("last_error")) {
            items.addObject().put("severity", "warning").put("code", "last_job_error").put("title", "The most recent job reported an error")
                    .put("detail", snapshot.path("last_error").asText());
        }
        int pending = result.path("stats").path("pendingFilings").asInt();
        if (pending > 0) {
            items.addObject().put("severity", "info").put("code", "pending_filings").put("title", "EDGAR filings are pending")
                    .put("detail", pending + " filing(s) remain in the database queue.");
        }
        diagnostics.put("ok", items.isEmpty()).put("headline", items.isEmpty() ? "No pipeline issues reported" : "Review pipeline status");
        return result;
    }

    @GetMapping("/purchases")
    Map<String, ?> purchases(@RequestParam(defaultValue = "") String q, @RequestParam(defaultValue = "50") int limit) {
        String query = search(q);
        return list("purchases", history.recent(query, Math.clamp(limit, 1, 200)), query);
    }

    @GetMapping("/candidates")
    Map<String, ?> candidates(@RequestParam(defaultValue = "") String q,
                              @RequestParam(defaultValue = "") @Pattern(regexp = "|pending|selected|rejected|alert|watchlist|silence") String status,
                              @RequestParam(defaultValue = "50") int limit) {
        String query = search(q);
        var rows = queries.candidates(status, query, Math.clamp(limit, 1, 200));
        return Map.of("candidates", rows, "count", rows.size(), "query", query, "generated_at", AgentSettings.now(),
                "counts", queries.counts("candidates"));
    }

    @GetMapping("/messages")
    Map<String, ?> messages(@RequestParam(defaultValue = "") String q, @RequestParam(defaultValue = "50") int limit) {
        String query = search(q);
        var events = queries.messages(query, Math.clamp(limit, 1, 200));
        var deliveries = queries.deliveriesByEvent(
                events.stream().map(event -> event.path("event_id").asText()).toList());
        var rows = events.stream()
                .map(event -> message(event, deliveries.getOrDefault(event.path("event_id").asText(), List.of())))
                .toList();
        return list("messages", rows, query);
    }

    private ObjectNode message(JsonNode event, List<Map<String, Object>> deliveries) {
        var result = json.createObjectNode();
        for (String field : List.of("event_id", "ticker", "issuer_name", "priority", "status", "score", "generated_at", "sec_url")) {
            result.set(field, event.path(field));
        }
        result.put("text", String.join("\n", TelegramDelivery.formatChunks(event)));
        result.set("deliveries", json.valueToTree(deliveries));
        return result;
    }

    @GetMapping("/capture")
    ObjectNode capture() { return capture.status(); }

    @PostMapping("/capture")
    ResponseEntity<?> start(@Valid @RequestBody HistoricalCapture.Request body) {
        return ResponseEntity.accepted().body(capture.start(body));
    }

    @PostMapping("/capture/cancel")
    ObjectNode cancel() { return capture.cancel(); }

    @PostMapping("/capture/resume")
    ResponseEntity<?> resume() { return ResponseEntity.accepted().body(capture.resume(false)); }

    @PostMapping("/capture/retry")
    ResponseEntity<?> retry() { return ResponseEntity.accepted().body(capture.resume(true)); }

    private static Map<String, ?> list(String key, List<?> rows, String query) {
        return Map.of(key, rows, "count", rows.size(), "query", query, "generated_at", AgentSettings.now());
    }

    private static String search(String raw) {
        String query = raw.strip();
        return query.substring(0, Math.min(query.length(), 120));
    }
}
