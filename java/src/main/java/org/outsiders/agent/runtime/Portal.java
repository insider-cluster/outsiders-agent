package org.outsiders.agent.runtime;

import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Map;
import org.springframework.context.annotation.Profile;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import org.springframework.web.util.HtmlUtils;

@RestController
@Profile("agent")
class Portal {
    private static final String SERVICE = "outsiders-agent";
    private final AgentStore store;
    private final AgentSettings settings;
    private final AgentJobs jobs;
    private final AgentWorkflow workflow;
    private final SignalEvents events;
    private final ObjectMapper json;
    private final SignalMemory memory;
    private final PriceEnrichment prices;
    private final Instant start = Instant.now();
    private final String index;
    private final String admin;

    Portal(AgentStore store, AgentSettings settings, AgentJobs jobs, AgentWorkflow workflow, SignalEvents events,
           ObjectMapper json, SignalMemory memory, PriceEnrichment prices) throws IOException {
        this.store = store;
        this.settings = settings;
        this.jobs = jobs;
        this.workflow = workflow;
        this.events = events;
        this.json = json;
        this.memory = memory;
        this.prices = prices;
        index = new ClassPathResource("ui/index.html").getContentAsString(StandardCharsets.UTF_8);
        admin = new ClassPathResource("ui/admin.html").getContentAsString(StandardCharsets.UTF_8);
    }

    @GetMapping(value = "/", produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> index(HttpServletRequest request) {
        return ResponseEntity.ok().header("Cache-Control", "no-store").body(index.replace("{{BASE_URL}}", base(request)));
    }

    @GetMapping("/admin")
    ResponseEntity<Void> redirect() {
        return ResponseEntity.status(302).header("Location", "/admin/info").build();
    }

    @GetMapping(value = {"/admin/info", "/admin/evaluations", "/admin/rules", "/admin/operations"},
            produces = MediaType.TEXT_HTML_VALUE)
    String admin() {
        return admin;
    }

    @GetMapping(value = "/sitemap.xml", produces = MediaType.APPLICATION_XML_VALUE)
    String sitemap(HttpServletRequest request) {
        return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\"><url><loc>"
                + base(request) + "/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url></urlset>\n";
    }

    @GetMapping("/favicon.ico")
    ResponseEntity<Void> favicon() {
        return ResponseEntity.status(302).header("Location", "/favicon.svg").build();
    }

    @GetMapping("/healthz")
    ObjectNode health() {
        var outcome = jobs.snapshot();
        var info = json.createObjectNode().put("status", "ok").put("service", SERVICE).put("version", "0.1.0")
                .put("mock_mode", settings.mock()).put("uptime_seconds", Instant.now().getEpochSecond() - start.getEpochSecond())
                .put("timestamp", AgentSettings.now()).put("sse_clients", events.size());
        info.set("db", stats());
        var publicJob = outcome.deepCopy();
        if (publicJob.hasNonNull("last_error")) {
            publicJob.put("last_error", "job_error");
        }
        var publicSummary = publicJob.path("last_summary");
        if (publicSummary.isObject() && publicSummary.path("errors").isArray()) {
            int count = publicSummary.path("errors").size();
            var errors = ((ObjectNode) publicSummary).putArray("errors");
            for (int i = 0; i < count; i++) {
                errors.add("stage_error");
            }
        }
        info.set("jobs", publicJob);
        info.set("scheduler", scheduler(publicJob));
        info.set("rules", rules());
        info.set("connectors", json.valueToTree(connectors()));
        info.set("llm", json.valueToTree(llm()));
        info.set("prices", prices.status());
        return info;
    }

    @GetMapping(value = "/api/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    ResponseEntity<SseEmitter> events() {
        int signals = store.jdbc().queryForObject("SELECT count(*) FROM signals", Integer.class);
        return ResponseEntity.ok().header("Cache-Control", "no-cache").header("X-Accel-Buffering", "no")
                .body(events.subscribe(Map.of("service", SERVICE, "mock_mode", settings.mock(), "signals", signals)));
    }

    ObjectNode stats() {
        var row = store.jdbc().queryForMap("""
                SELECT (SELECT count(*) FROM signals) AS "signals", (SELECT count(*) FROM purchases) AS "purchases",
                    (SELECT count(*) FROM seen_filings) AS "seenFilings", (SELECT count(*) FROM evals) AS "evals",
                    (SELECT count(DISTINCT event_id) FROM deliveries WHERE status IN ('sent', 'mock')) AS "deliveredSignals",
                    (SELECT count(*) FROM candidates) AS "candidates",
                    (SELECT count(*) FROM candidates WHERE status = 'pending') AS "pendingCandidates",
                    (SELECT count(*) FROM agent_decisions) AS "decisions",
                    (SELECT max(generated_at) FROM signals) AS "lastSignalAt",
                    (SELECT count(*) FROM live_filings) AS "pendingFilings",
                    (SELECT count(*) FROM delivery_outbox WHERE completed_at IS NULL) AS "pendingDeliveries",
                    (SELECT count(*) FROM delivery_outbox WHERE completed_at IS NOT NULL AND last_error IS NOT NULL) AS "failedDeliveries"
                """);
        return json.valueToTree(row);
    }

    ObjectNode scheduler(ObjectNode outcome) {
        var result = json.createObjectNode().put("enabled", !settings.mock() && settings.flag("SCHEDULER_ENABLED", true))
                .put("running", !outcome.path("running").isNull()).put("interval_seconds", settings.integer("POLL_INTERVAL_SECONDS", 120))
                .put("polls", jobs.polls()).put("edgar_configured", !settings.mock()).put("mock_mode", settings.mock());
        result.set("last_run_at", outcome.path("last_run_at"));
        result.set("last_poll_at", outcome.path("last_poll_at_by_reason").path("internal"));
        result.set("last_summary", outcome.path("last_summary"));
        result.set("last_error", outcome.path("last_error"));
        return result;
    }

    ObjectNode rules() {
        var ruleset = workflow.ruleset();
        ObjectNode rules = json.valueToTree(ruleset.thresholds());
        return rules.put("rulesetId", ruleset.id());
    }

    ObjectNode agent() {
        return json.createObjectNode().put("enabled", settings.flag("AGENT_ENABLED", true))
                .put("minScore", settings.integer("AGENT_MIN_SCORE", 45))
                .put("triageTopK", settings.integer("AGENT_TRIAGE_TOP_K", 5))
                .put("triageMaxCandidates", settings.integer("AGENT_TRIAGE_MAX_CANDIDATES", 20))
                .put("alertMinConfidence", settings.integer("AGENT_ALERT_MIN_CONFIDENCE", 65))
                .put("watchlistMinConfidence", settings.integer("AGENT_WATCHLIST_MIN_CONFIDENCE", 40))
                .put("feedbackEnabled", settings.flag("AGENT_FEEDBACK_ENABLED", true))
                .put("feedbackHorizon", settings.integer("AGENT_FEEDBACK_HORIZON", 20))
                .put("feedbackMinSamples", settings.integer("AGENT_FEEDBACK_MIN_SAMPLES", settings.mock() ? 1 : 5))
                .put("learningRate", settings.decimal("AGENT_LEARNING_RATE", 0.05))
                .put("weightMin", settings.decimal("AGENT_WEIGHT_MIN", 0.5))
                .put("weightMax", settings.decimal("AGENT_WEIGHT_MAX", 2));
    }

    Map<String, ?> connectors() {
        boolean telegram = !settings.get("TELEGRAM_CHAT_ID", "").isEmpty()
                && (!settings.get("TELEGRAM_GATEWAY_URL", "").isEmpty() || !settings.get("TELEGRAM_BOT_TOKEN", "").isEmpty());
        return Map.of("telegram", connector(telegram), "exa", connector(!settings.get("EXA_API_KEY", "").isEmpty()
                || !settings.get("EXA_CONNECTION_ID", "").isEmpty()), "pinecone", connector(memory.enabled()));
    }

    Map<String, ?> llm() {
        String provider = settings.get("LLM_PROVIDER", "openai");
        boolean enabled = !settings.mock() && !"disabled".equals(provider) && (!settings.get("LLM_BASE_URL", "").isEmpty()
                || !settings.get("OLLAMA_CONNECTION_ID", "").isEmpty());
        return Map.of("enabled", enabled, "provider", provider, "detail", enabled ? settings.get("LLM_MODEL", "gpt-4.1-mini")
                : "deterministic fallback");
    }

    private Map<String, String> connector(boolean enabled) {
        String state = settings.mock() ? "mock" : enabled ? "ready" : "disabled";
        return Map.of("status", state, "detail", enabled ? "configured" : state);
    }

    private String base(HttpServletRequest request) {
        String requested = request.getRequestURL().toString();
        String url = settings.get("PUBLIC_BASE_URL", requested.substring(0, requested.length() - request.getRequestURI().length()));
        return HtmlUtils.htmlEscape(url.replaceFirst("/+$", ""));
    }
}
