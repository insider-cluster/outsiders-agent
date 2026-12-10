package org.outsiders.agent.runtime;

import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;

@Service
@Profile("agent")
public class AgentJobs implements ApplicationRunner {
    private static final Logger LOGGER = LoggerFactory.getLogger(AgentJobs.class);
    private static final String STATUS = "agent:last_job_status";
    private static final String SESSION = "last_scheduled_eval_session";
    private final AgentStore store;
    private final AgentSchema schema;
    private final AgentWorkflow workflow;
    private final LiveEvaluation evaluations;
    private final AgentSettings settings;
    private final ObjectMapper json;
    private final SpriteTasks tasks;
    private final java.util.concurrent.ExecutorService worker =
            Executors.newSingleThreadExecutor(Thread.ofVirtual().name("outsiders-job").factory());
    private final java.util.concurrent.ScheduledExecutorService timer =
            Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().daemon().name("outsiders-scheduler").factory());

    private ObjectNode snapshot;
    private ObjectNode evaluation;
    private volatile boolean ready;
    private volatile SpriteTasks.Hold captureHold;
    private boolean stopping;
    private int polls;

    AgentJobs(AgentStore store, AgentSchema schema, AgentWorkflow workflow, LiveEvaluation evaluations,
              AgentSettings settings, ObjectMapper json, SpriteTasks tasks) {
        this.store = store;
        this.schema = schema;
        this.workflow = workflow;
        this.evaluations = evaluations;
        this.settings = settings;
        this.json = json;
        this.tasks = tasks;
        this.snapshot = json.createObjectNode().putNull("running").putNull("last_run_at").putNull("last_kind")
                .putNull("last_reason").putNull("last_summary").putNull("last_evaluated").putNull("last_error").putNull("last_run_id");
        this.snapshot.putObject("last_poll_at_by_reason").putNull("external").putNull("internal").putNull("telegram");
    }

    @Override
    public void run(ApplicationArguments arguments) throws Exception {
        schema.migrate();
        String previous = store.state(STATUS);
        if (previous != null) {
            try {
                var saved = store.tree(previous);
                if (saved.path("version").asInt() == 1 && saved.path("snapshot").isObject()) {
                    snapshot.setAll((ObjectNode) saved.path("snapshot"));
                    if (saved.path("evaluation").isObject()) {
                        evaluation = (ObjectNode) saved.path("evaluation");
                    }
                    if (!snapshot.path("running").isNull()) {
                        if ("eval".equals(snapshot.path("running").asText()) && evaluation != null) {
                            evaluation.put("error", "job_interrupted");
                        }
                        snapshot.putNull("running").put("last_error", "job_interrupted");
                        persist();
                    }
                }
            } catch (IllegalArgumentException invalidLegacyState) {
                LOGGER.warn("Ignoring invalid persisted job status");
            }
        }
        synchronized (this) {
            ready = true;
        }
        if (settings.flag("SCHEDULER_ENABLED", true)) {
            timer.scheduleWithFixedDelay(() -> {
                try {
                    submit("poll", "internal", null);
                } catch (RuntimeException error) {
                    LOGGER.warn("Could not schedule SEC poll", error);
                }
            }, 0, settings.integer("POLL_INTERVAL_SECONDS", 120), TimeUnit.SECONDS);
        }
    }

    public boolean ready() {
        return ready;
    }

    synchronized int polls() {
        return polls;
    }

    public synchronized ObjectNode snapshot() {
        return snapshot.deepCopy();
    }

    public synchronized ObjectNode evaluation() {
        var result = json.createObjectNode().set("running", snapshot.path("running"));
        ((ObjectNode) result).set("last_run", evaluation == null ? json.nullNode() : evaluation.deepCopy());
        return (ObjectNode) result;
    }

    public synchronized Map<String, ?> submit(String kind, String reason, String session) {
        if (!ready || stopping) {
            return Map.of("accepted", false, "reason", stopping ? "shutting_down" : "starting_up");
        }
        if (!snapshot.path("running").isNull()) {
            return Map.of("accepted", false, "reason", "already_running:" + snapshot.path("running").asText());
        }
        if (session != null && session.equals(store.state(SESSION))) {
            return Map.of("accepted", false, "reason", "already_evaluated");
        }
        SpriteTasks.Hold hold;
        try {
            hold = tasks.acquire("eval".equals(kind) ? "outsiders-agent-eval" : "outsiders-agent-job", "5m");
        } catch (java.io.IOException unavailable) {
            return Map.of("accepted", false, "reason", "sprite_task_unavailable", "task_available", true);
        }
        String run = UUID.randomUUID().toString();
        String now = AgentSettings.now();
        snapshot.put("running", kind).put("last_kind", kind).put("last_reason", reason).put("last_run_id", run)
                .put("last_run_at", now).putNull("last_error");
        if ("poll".equals(kind)) {
            ((ObjectNode) snapshot.path("last_poll_at_by_reason")).put(reason, now);
            if ("internal".equals(reason)) {
                polls++;
            }
        }
        if ("eval".equals(kind)) {
            evaluation = json.createObjectNode().put("run_id", run).put("reason", reason).put("started_at", now)
                    .putNull("finished_at").putNull("evaluated").putNull("error");
        }
        persist();
        worker.submit(() -> execute(kind, reason, session, hold));
        return Map.of("accepted", true, "run_id", run, "reason", "started", "task_available", hold.active());
    }

    private void execute(String kind, String reason, String session, SpriteTasks.Hold hold) {
        String error = null;
        try {
            if ("poll".equals(kind)) {
                var summary = workflow.poll();
                synchronized (this) {
                    snapshot.set("last_summary", json.valueToTree(summary));
                }
                if (!summary.errors().isEmpty()) {
                    error = "poll_partially_failed";
                }
            } else {
                var outcome = evaluations.evaluate(settings.integer("EVAL_BATCH_SIZE", 50));
                synchronized (this) {
                    snapshot.put("last_evaluated", outcome.written());
                    evaluation.put("evaluated", outcome.written()).set("outcome", json.valueToTree(outcome));
                }
                if (outcome.failed() > 0) {
                    error = "evaluation_partially_failed";
                } else if (session != null) {
                    store.writeState(SESSION, session);
                }
            }
        } catch (InterruptedException interrupted) {
            error = "job_interrupted";
        } catch (Exception failure) {
            error = kind + "_failed";
            LOGGER.warn("Agent job failed: {}", kind, failure);
        } finally {
            hold.close();
            synchronized (this) {
                String finished = AgentSettings.now();
                snapshot.putNull("running").put("last_run_at", finished).put("last_error", error);
                if ("poll".equals(kind)) {
                    ((ObjectNode) snapshot.path("last_poll_at_by_reason")).put(reason, finished);
                } else {
                    evaluation.put("finished_at", finished).put("error", error);
                }
                persist();
            }
        }
    }

    private void persist() {
        try {
            var state = json.createObjectNode().put("version", 1);
            state.set("snapshot", snapshot);
            state.set("evaluation", evaluation == null ? json.nullNode() : evaluation);
            store.writeState(STATUS, store.encode(state));
        } catch (RuntimeException error) {
            LOGGER.warn("Could not persist agent job status");
        }
    }

    boolean taskSocketAvailable() {
        return tasks.available();
    }

    boolean captureTaskActive() {
        var hold = captureHold;
        return hold != null && hold.active();
    }

    java.time.Instant captureTaskExpiresAt() {
        var hold = captureHold;
        return hold == null ? null : hold.expiresAt();
    }

    synchronized boolean startCapture(Runnable persistRequest, Runnable work) {
        if (!ready || stopping || !snapshot.path("running").isNull()) {
            return false;
        }
        SpriteTasks.Hold hold;
        try {
            hold = tasks.acquire("outsiders-agent-capture", "5m");
        } catch (java.io.IOException unavailable) {
            return false;
        }
        captureHold = hold;
        try {
            persistRequest.run();
        } catch (RuntimeException error) {
            captureHold = null;
            hold.close();
            throw error;
        }
        snapshot.put("running", "capture");
        worker.execute(() -> {
            try (hold) {
                work.run();
            } finally {
                synchronized (this) {
                    if (captureHold == hold) {
                        captureHold = null;
                    }
                    snapshot.putNull("running");
                }
            }
        });
        return true;
    }

    @PreDestroy
    public void close() throws InterruptedException {
        synchronized (this) {
            stopping = true;
        }
        timer.shutdownNow();
        worker.shutdownNow();
        worker.awaitTermination(35, TimeUnit.SECONDS);
    }
}
