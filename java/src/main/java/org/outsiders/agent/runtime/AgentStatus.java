package org.outsiders.agent.runtime;

import java.time.Instant;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** Dashboard data. Use Actuator health for lightweight infrastructure probes. */
@Service
class AgentStatus {
    static final String SERVICE = "outsiders-agent";
    private final Instant start = Instant.now();
    private final JdbcTemplate jdbc;
    private final AgentSettings settings;
    private final AgentJobs jobs;
    private final AgentWorkflow workflow;
    private final SignalEvents events;
    private final ObjectMapper json;
    private final SignalMemory memory;
    private final PriceEnrichment prices;

    AgentStatus(JdbcTemplate jdbc, AgentSettings settings, AgentJobs jobs, AgentWorkflow workflow, SignalEvents events,
                ObjectMapper json, SignalMemory memory, PriceEnrichment prices) {
        this.jdbc = jdbc;
        this.settings = settings;
        this.jobs = jobs;
        this.workflow = workflow;
        this.events = events;
        this.json = json;
        this.memory = memory;
        this.prices = prices;
    }

    ObjectNode overview(boolean admin) {
        var info = json.createObjectNode().put("status", "ok").put("service", SERVICE).put("version", "0.1.0")
                .put("uptime_seconds", Instant.now().getEpochSecond() - start.getEpochSecond())
                .put("timestamp", AgentSettings.now()).put("sse_clients", events.size());
        info.set(admin ? "stats" : "db", stats());
        ObjectNode snapshot = json.valueToTree(jobs.snapshot());
        if (!admin) {
            if (snapshot.hasNonNull("last_error")) snapshot.put("last_error", "job_error");
            var errors = snapshot.path("last_summary").path("errors");
            if (errors.isArray()) {
                var safe = ((ObjectNode) snapshot.get("last_summary")).putArray("errors");
                errors.forEach(ignored -> safe.add("stage_error"));
            }
        }
        info.set("jobs", snapshot);
        var scheduler = info.putObject("scheduler").put("enabled", settings.jobs().schedulerEnabled())
                .put("running", snapshot.hasNonNull("running")).put("interval_seconds", settings.jobs().intervalSeconds())
                .put("polls", jobs.polls()).put("edgar_configured", true);
        scheduler.set("last_poll_at", snapshot.path("last_poll_at_by_reason").path("internal"));
        for (String name : new String[]{"last_run_at", "last_summary", "last_error"}) scheduler.set(name, snapshot.path(name));
        info.set("rules", rules());
        var connectors = settings.connectors();
        info.set("connectors", json.valueToTree(Map.of("telegram", connector(settings.telegram().enabled()),
                "exa", connector(!connectors.exaApiKey().isBlank() || !connectors.exaConnectionId().isBlank()),
                "pinecone", connector(memory.enabled()))));
        var llm = settings.llm();
        info.putObject("llm").put("enabled", llm.enabled()).put("provider", llm.provider())
                .put("detail", llm.enabled() ? llm.model() : "deterministic fallback");
        info.set("prices", prices.status());
        return info;
    }

    ObjectNode rules() {
        var ruleset = workflow.ruleset();
        ObjectNode rules = json.valueToTree(ruleset.thresholds());
        return rules.put("rulesetId", ruleset.id());
    }

    int signalCount() { return jdbc.queryForObject("SELECT count(*) FROM signals", Integer.class); }

    ObjectNode stats() {
        return json.valueToTree(jdbc.queryForMap("""
                SELECT (SELECT count(*) FROM signals) AS "signals", (SELECT count(*) FROM purchases) AS "purchases",
                    (SELECT count(*) FROM seen_filings) AS "seenFilings", (SELECT count(*) FROM evals) AS "evals",
                    (SELECT count(DISTINCT event_id) FROM deliveries WHERE status = 'sent') AS "deliveredSignals",
                    (SELECT count(*) FROM candidates) AS "candidates",
                    (SELECT count(*) FROM candidates WHERE status = 'pending') AS "pendingCandidates",
                    (SELECT count(*) FROM agent_decisions) AS "decisions",
                    (SELECT max(generated_at) FROM signals) AS "lastSignalAt",
                    (SELECT count(*) FROM live_filings) AS "pendingFilings",
                    (SELECT count(*) FROM delivery_outbox WHERE completed_at IS NULL) AS "pendingDeliveries",
                    (SELECT count(*) FROM delivery_outbox WHERE completed_at IS NOT NULL AND last_error IS NOT NULL) AS "failedDeliveries"
                """));
    }

    private static Map<String, String> connector(boolean enabled) {
        return Map.of("status", enabled ? "ready" : "disabled", "detail", enabled ? "configured" : "disabled");
    }
}
