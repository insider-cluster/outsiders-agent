package org.outsiders.agent.runtime;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.annotation.PostConstruct;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.core.task.TaskExecutor;
import org.springframework.core.task.TaskRejectedException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

@Service
@DependsOnDatabaseInitialization
@RegisterReflectionForBinding({AgentJobs.State.class, AgentJobs.Submission.class, AgentJobs.EvaluationStatus.class})
class AgentJobs {
    private static final Logger LOGGER = LoggerFactory.getLogger(AgentJobs.class);
    private static final String STATUS = "agent:last_job_status";
    private static final String SESSION = "last_scheduled_eval_session";
    private final AgentStore store;
    private final AgentWorkflow workflow;
    private final LiveEvaluation evaluations;
    private final AgentSettings.Jobs settings;
    private final SpriteTasks tasks;
    private final TaskExecutor worker;
    private final Map<String, String> pollTimes = new HashMap<>();
    private String running, lastRunAt, lastKind, lastReason, lastError, lastRunId;
    private AgentWorkflow.Summary lastSummary;
    private Integer lastEvaluated;
    private Evaluation evaluation;
    private volatile SpriteTasks.Hold captureHold;
    private boolean stopping;
    private int polls;

    record Snapshot(String running, @JsonProperty("last_run_at") String lastRunAt,
                    @JsonProperty("last_kind") String lastKind, @JsonProperty("last_reason") String lastReason,
                    @JsonProperty("last_summary") AgentWorkflow.Summary lastSummary,
                    @JsonProperty("last_evaluated") Integer lastEvaluated, @JsonProperty("last_error") String lastError,
                    @JsonProperty("last_run_id") String lastRunId,
                    @JsonProperty("last_poll_at_by_reason") Map<String, String> pollTimes) {}
    record Evaluation(@JsonProperty("run_id") String runId, String reason, @JsonProperty("started_at") String startedAt,
                      @JsonProperty("finished_at") String finishedAt, Integer evaluated, String error,
                      LiveEvaluation.Outcome outcome) {}
    record EvaluationStatus(String running, @JsonProperty("last_run") Evaluation lastRun) {}
    record State(int version, Snapshot snapshot, Evaluation evaluation) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    record Submission(boolean accepted, String reason, @JsonProperty("run_id") String runId,
                      @JsonProperty("task_available") Boolean taskAvailable) {
        static Submission rejected(String reason) { return new Submission(false, reason, null, null); }
    }

    AgentJobs(AgentStore store, AgentWorkflow workflow, LiveEvaluation evaluations, AgentSettings settings,
              SpriteTasks tasks, @Qualifier("agentWorker") TaskExecutor worker) {
        this.store = store;
        this.workflow = workflow;
        this.evaluations = evaluations;
        this.settings = settings.jobs();
        this.tasks = tasks;
        this.worker = worker;
    }

    @PostConstruct
    void restore() {
        pollTimes.put("external", null);
        pollTimes.put("internal", null);
        pollTimes.put("telegram", null);
        State saved;
        try {
            saved = store.decode(store.state(STATUS), State.class);
        } catch (IllegalArgumentException invalid) {
            LOGGER.warn("Ignoring invalid persisted job status");
            return;
        }
        if (saved == null || saved.version() != 1 || saved.snapshot() == null) return;
        Snapshot previous = saved.snapshot();
        if (previous.pollTimes() != null) pollTimes.putAll(previous.pollTimes());
        lastRunId = previous.lastRunId();
        lastRunAt = previous.lastRunAt();
        lastKind = previous.lastKind();
        lastReason = previous.lastReason();
        lastEvaluated = previous.lastEvaluated();
        lastSummary = previous.lastSummary();
        lastError = previous.lastError();
        evaluation = saved.evaluation();
        if (previous.running() != null) {
            lastError = "job_interrupted";
            if ("eval".equals(previous.running()) && evaluation != null) {
                evaluation = new Evaluation(evaluation.runId(), evaluation.reason(), evaluation.startedAt(),
                        AgentSettings.now(), evaluation.evaluated(), lastError, evaluation.outcome());
            }
            persist();
        }
    }

    @Scheduled(fixedDelayString = "${outsiders.jobs.interval-seconds}", timeUnit = TimeUnit.SECONDS)
    void poll() {
        if (settings.schedulerEnabled()) submit("poll", "internal", null);
    }

    synchronized int polls() { return polls; }

    synchronized Snapshot snapshot() {
        return new Snapshot(running, lastRunAt, lastKind, lastReason, lastSummary, lastEvaluated, lastError,
                lastRunId, new HashMap<>(pollTimes));
    }

    synchronized EvaluationStatus evaluation() { return new EvaluationStatus(running, evaluation); }

    synchronized Submission submit(String kind, String reason, String session) {
        if (stopping) return Submission.rejected("shutting_down");
        if (running != null) return Submission.rejected("already_running:" + running);
        if (session != null && session.equals(store.state(SESSION))) return Submission.rejected("already_evaluated");
        boolean eval = "eval".equals(kind);
        SpriteTasks.Hold hold;
        try {
            hold = tasks.acquire(eval ? "outsiders-agent-eval" : "outsiders-agent-job", Duration.ofMinutes(5));
        } catch (IOException unavailable) {
            return new Submission(false, "sprite_task_unavailable", null, true);
        }
        running = lastKind = kind;
        lastReason = reason;
        lastRunId = UUID.randomUUID().toString();
        lastRunAt = AgentSettings.now();
        lastError = null;
        if (eval) {
            evaluation = new Evaluation(lastRunId, reason, lastRunAt, null, null, null, null);
        } else {
            pollTimes.put(reason, lastRunAt);
            if ("internal".equals(reason)) polls++;
        }
        persist();
        try {
            worker.execute(() -> execute(eval, session, hold));
        } catch (TaskRejectedException shutdown) {
            hold.close();
            running = null;
            lastError = "shutting_down";
            persist();
            return Submission.rejected(lastError);
        }
        return new Submission(true, "started", lastRunId, hold.active());
    }

    private void execute(boolean eval, String session, SpriteTasks.Hold hold) {
        String error = null;
        AgentWorkflow.Summary summary = null;
        LiveEvaluation.Outcome outcome = null;
        try (hold) {
            if (eval) {
                outcome = evaluations.evaluate(settings.evalBatchSize());
                if (outcome.failed() > 0) error = "evaluation_partially_failed";
                else if (session != null) store.writeState(SESSION, session);
            } else {
                summary = workflow.poll();
                if (!summary.errors().isEmpty()) error = "poll_partially_failed";
            }
        } catch (InterruptedException interrupted) {
            error = "job_interrupted";
        } catch (Exception failure) {
            error = eval ? "eval_failed" : "poll_failed";
            LOGGER.warn("Agent job failed", failure);
        } finally {
            synchronized (this) {
                running = null;
                lastError = error;
                lastRunAt = AgentSettings.now();
                if (eval) {
                    if (outcome != null) lastEvaluated = outcome.written();
                    evaluation = new Evaluation(lastRunId, lastReason, evaluation.startedAt(), lastRunAt,
                            outcome == null ? null : outcome.written(), error, outcome);
                } else {
                    if (summary != null) lastSummary = summary;
                    pollTimes.put(lastReason, lastRunAt);
                }
                persist();
            }
        }
    }

    private void persist() {
        try {
            store.writeState(STATUS, store.encode(new State(1, snapshot(), evaluation)));
        } catch (RuntimeException error) {
            LOGGER.warn("Could not persist agent job status", error);
        }
    }

    boolean taskSocketAvailable() { return tasks.available(); }
    boolean captureTaskActive() {
        var hold = captureHold;
        return hold != null && hold.active();
    }
    Instant captureTaskExpiresAt() {
        var hold = captureHold;
        return hold == null ? null : hold.expiresAt();
    }

    synchronized boolean startCapture(Runnable persistRequest, Runnable work) {
        if (stopping || running != null) return false;
        SpriteTasks.Hold hold;
        try {
            hold = tasks.acquire("outsiders-agent-capture", Duration.ofMinutes(5));
        } catch (IOException unavailable) {
            return false;
        }
        captureHold = hold;
        running = "capture";
        try {
            persistRequest.run();
            worker.execute(() -> {
                try (hold) {
                    work.run();
                } finally {
                    finishCapture();
                }
            });
        } catch (RuntimeException failure) {
            finishCapture();
            hold.close();
            throw failure;
        }
        return true;
    }

    private synchronized void finishCapture() {
        captureHold = null;
        running = null;
    }

    @EventListener(ContextClosedEvent.class)
    synchronized void stop() { stopping = true; }
}
