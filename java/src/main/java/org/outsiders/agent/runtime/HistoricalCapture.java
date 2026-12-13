package org.outsiders.agent.runtime;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.NotNull;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.Semaphore;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import org.outsiders.agent.edgar.SecClient;
import org.outsiders.agent.edgar.SecClient.Filing;
import org.outsiders.agent.rules.Ruleset;
import org.springframework.stereotype.Service;

@Service
class HistoricalCapture {
    static final class CaptureException extends RuntimeException {
        final int status;
        final String code;
        CaptureException(int status, String code, String detail) {
            super(detail);
            this.status = status;
            this.code = code;
        }
    }
    record Plan(int indexRows, int form4Filings, long indexMs, List<Filing> filings) {}
    private static final String STATE = "capture:current";
    private final AgentSettings settings;
    private final AgentStore store;
    private final AgentJobs jobs;
    private final AgentWorkflow workflow;
    private final CandidatePipeline pipeline;
    private final TelegramDelivery telegram;
    private final FilingProcessor processor;
    private final ObjectMapper json;
    private final Semaphore downloadSlots;
    private ObjectNode snapshot;
    private volatile Thread thread;
    private volatile boolean cancelled;
    private boolean restored;

    HistoricalCapture(AgentSettings settings, AgentStore store, AgentJobs jobs, AgentWorkflow workflow,
                      CandidatePipeline pipeline, TelegramDelivery telegram, FilingProcessor processor, ObjectMapper json) {
        this.settings = settings;
        this.store = store;
        this.jobs = jobs;
        this.workflow = workflow;
        this.pipeline = pipeline;
        this.telegram = telegram;
        this.processor = processor;
        this.json = json;
        downloadSlots = new Semaphore(settings.edgar().downloadConcurrency(), true);
        snapshot = idle();
    }

    private ObjectNode idle() {
        var state = json.createObjectNode().put("state", "idle").putNull("request").put("total_days", 0)
                .put("completed_days", 0).putNull("current_day").putNull("started_at").putNull("finished_at")
                .put("cancel_requested", false).putNull("error").putNull("last_day").putNull("result").putNull("retry_days");
        state.putArray("days");
        state.putArray("download_progress");
        state.putObject("task").put("available", false).put("active", false).putNull("last_refresh_at").putNull("expires_at").putNull("error");
        return state;
    }

    synchronized ObjectNode status() {
        restore();
        var result = snapshot.deepCopy();
        var task = result.putObject("task")
                .put("available", jobs.taskSocketAvailable())
                .put("active", jobs.captureTaskActive())
                .putNull("last_refresh_at")
                .putNull("error");
        var expiresAt = jobs.captureTaskExpiresAt();
        if (expiresAt == null) {
            task.putNull("expires_at");
        } else {
            task.put("expires_at", AgentSettings.timestamp(expiresAt));
        }
        return result;
    }

    private void restore() {
        if (restored) {
            return;
        }
        String saved = store.state(STATE);
        if (saved != null) {
            var node = store.tree(saved);
            if (node.path("version").asInt() == 1 && node.path("snapshot").isObject()) {
                snapshot.setAll((ObjectNode) node.path("snapshot"));
                if ("running".equals(snapshot.path("state").asText())) {
                    snapshot.put("state", "interrupted").put("error", "Service stopped: resume from the console.")
                            .putNull("current_day").put("finished_at", AgentSettings.now());
                    persist();
                }
            }
        }
        restored = true;
    }

    record Request(String mode, @NotNull LocalDate from, @NotNull LocalDate to,
                   @JsonProperty("max_documents_per_day") Integer maxDocumentsPerDay,
                   Boolean deliver, Boolean force) {}

    synchronized ObjectNode start(Request input) {
        restore();
        if ("running".equals(snapshot.path("state").asText())) {
            throw new CaptureException(409, "capture_running", "A capture is already running.");
        }
        String mode = input.mode() == null ? "replay" : input.mode();
        if (!Set.of("download", "analysis", "replay").contains(mode)) {
            throw new CaptureException(400, "invalid_mode", "Choose a supported historical operation.");
        }
        LocalDate from = input.from();
        LocalDate to = input.to();
        long count = ChronoUnit.DAYS.between(from, to) + 1;
        int max = settings.admin().maxDays();
        if (count < 1) {
            throw new CaptureException(400, "invalid_range", "The start date must be before the end date.");
        }
        if (to.isAfter(LocalDate.now(ZoneOffset.UTC))) {
            throw new CaptureException(400, "future_date", "The end date cannot be in the future.");
        }
        if (count > max) {
            throw new CaptureException(400, "range_too_long", "The range exceeds the maximum of " + max + " days.");
        }
        int limit = input.maxDocumentsPerDay() == null ? settings.admin().defaultDocumentsPerDay() : input.maxDocumentsPerDay();
        if (limit < 1 || limit > settings.admin().maxDocumentsPerDay()) {
            throw new CaptureException(400, "invalid_document_limit", "Invalid maximum number of documents.");
        }
        var request = json.createObjectNode().put("mode", mode).put("from", from.toString()).put("to", to.toString())
                .put("maxDocumentsPerDay", limit).put("deliver", !"download".equals(mode) && Boolean.TRUE.equals(input.deliver()))
                .put("force", "replay".equals(mode) && Boolean.TRUE.equals(input.force()));
        if ("download".equals(mode)) {
            request.put("downloadId", UUID.randomUUID().toString());
        } else {
            request.put("rulesetId", workflow.ruleset().id());
        }
        var next = idle().put("total_days", count).put("started_at", AgentSettings.now());
        next.set("request", request);
        return launch(next, from.datesUntil(to.plusDays(1)).toList(), false);
    }

    synchronized ObjectNode resume(boolean failedOnly) {
        restore();
        var request = snapshot.path("request");
        String state = snapshot.path("state").asText();
        if (request.isNull() || "running".equals(state)) {
            throw new CaptureException(409, "nothing_to_resume", "No interrupted historical job can be resumed.");
        }
        var next = snapshot.deepCopy();
        var days = new ArrayList<LocalDate>();
        if (failedOnly && !"completed".equals(state)) {
            throw new CaptureException(409, "nothing_to_retry", "No completed historical download can be retried.");
        }
        if (failedOnly || next.path("retry_days").isArray()) {
            if (!"download".equals(request.path("mode").asText()) || !request.hasNonNull("downloadId")) {
                throw new CaptureException(409, "nothing_to_retry", "No per-filing historical download can be retried.");
            }
            for (var row : next.path("days")) {
                if (row.path("document_errors").asInt() > 0) {
                    days.add(date(row.path("day").asText()));
                }
            }
            ArrayNode retry = next.putArray("retry_days");
            days.forEach(day -> retry.add(day.toString()));
            failedOnly = true;
        } else if (Set.of("failed", "cancelled", "interrupted").contains(state)) {
            LocalDate start = date(request.path("from").asText());
            var last = next.path("last_day");
            if (!last.isNull() && last.hasNonNull("day")) {
                start = date(last.path("day").asText());
                if (!last.hasNonNull("error") || request.hasNonNull("downloadId")) start = start.plusDays(1);
            }
            var end = date(request.path("to").asText()).plusDays(1);
            if (start.isBefore(end)) days.addAll(start.datesUntil(end).toList());
        }
        if (days.isEmpty()) {
            throw new CaptureException(409, failedOnly ? "nothing_to_retry" : "nothing_to_resume", "No filing days to process.");
        }
        return launch(next, days, failedOnly);
    }

    private ObjectNode launch(ObjectNode next, List<LocalDate> days, boolean failedOnly) {
        var previous = snapshot;
        var running = next.put("state", "running").put("cancel_requested", false).putNull("finished_at").putNull("error");
        boolean accepted = jobs.startCapture(() -> {
            snapshot = running;
            cancelled = false;
            try {
                persist();
            } catch (RuntimeException error) {
                snapshot = previous;
                throw error;
            }
        }, () -> execute(days, failedOnly));
        if (!accepted) {
            throw new CaptureException(409, "capture_busy", "Another agent job is already running.");
        }
        return status();
    }

    synchronized ObjectNode cancel() {
        restore();
        if ("running".equals(snapshot.path("state").asText())) {
            cancelled = true;
            snapshot.put("cancel_requested", true);
            Thread active = thread;
            if (active != null) {
                active.interrupt();
            }
        }
        return status();
    }

    private void execute(List<LocalDate> days, boolean failedOnly) {
        thread = Thread.currentThread();
        String finish = "completed";
        String error = null;
        try {
            JsonNode request = status().path("request");
            if ("download".equals(request.path("mode").asText()) && request.hasNonNull("downloadId")) {
                downloadPairs(days, request, failedOnly);
            } else {
                for (LocalDate day : days) {
                    ensureActive();
                    progress(day);
                    saveDay(analyze(day, request));
                }
            }
        } catch (InterruptedException | CancellationException stop) {
            finish = cancelled ? "cancelled" : "interrupted";
            Thread.interrupted();
        } catch (Exception failure) {
            finish = "failed";
            error = failure instanceof IOException ? failure.getMessage() : "Historical operation failed";
        } finally {
            synchronized (this) {
                thread = null;
                String now = AgentSettings.now();
                snapshot.put("state", finish).put("finished_at", now).putNull("current_day").put("error", error)
                        .put("cancel_requested", false);
                if ("completed".equals(finish)) {
                    snapshot.putNull("retry_days");
                }
                snapshot.putArray("download_progress");
                var result = snapshot.putObject("result");
                result.set("days", snapshot.path("days"));
                result.put("from", snapshot.path("request").path("from").asText())
                        .put("to", snapshot.path("request").path("to").asText()).put("cancelled", "cancelled".equals(finish))
                        .put("started_at", snapshot.path("started_at").asText()).put("finished_at", now);
                var totals = result.putObject("totals");
                for (var fields : List.of(Map.entry("purchases", "purchases"), Map.entry("new_candidates", "newCandidates"),
                        Map.entry("new_signals", "newSignals"), Map.entry("duplicates", "duplicates"), Map.entry("delivered", "delivered"))) {
                    int count = 0;
                    for (var row : snapshot.path("days")) {
                        count += row.path(fields.getKey()).asInt();
                    }
                    totals.put(fields.getValue(), count);
                }
                persist();
            }
        }
    }

    private void downloadPairs(List<LocalDate> days, JsonNode request, boolean failedOnly) throws Exception {
        try (var pool = Executors.newFixedThreadPool(2, Thread.ofVirtual().factory())) {
            for (int index = 0; index < days.size(); index += 2) {
                ensureActive();
                progress(days.get(index));
                List<Callable<ObjectNode>> tasks = new ArrayList<>(2);
                for (var day : days.subList(index, Math.min(index + 2, days.size()))) {
                    tasks.add(() -> download(day, request, failedOnly));
                }
                for (var pending : pool.invokeAll(tasks)) {
                    try {
                        saveDay(pending.get());
                    } catch (ExecutionException failure) {
                        if (failure.getCause() instanceof Exception cause) throw cause;
                        throw failure;
                    }
                }
                synchronized (this) {
                    snapshot.putArray("download_progress");
                }
            }
        }
    }

    private void ensureActive() throws InterruptedException {
        if (cancelled || Thread.interrupted()) throw new InterruptedException();
    }

    private ObjectNode analyze(LocalDate day, JsonNode request) throws IOException, InterruptedException {
        long start = System.nanoTime();
        var rules = Ruleset.byId(request.path("rulesetId").asText(workflow.ruleset().id()));
        boolean send = request.path("deliver").asBoolean();
        FilingProcessor.Outcome detected;
        SecClient.Capture capture = null;
        if ("analysis".equals(request.path("mode").asText())) {
            detected = workflow.analyze(day, rules, send);
        } else {
            capture = workflow.sec().captureDay(day, request.path("maxDocumentsPerDay").asInt());
            detected = processor.replay(AgentWorkflow.purchases(capture.purchases()), capture.filings(),
                    rules, request.path("force").asBoolean(), send);
        }
        var triaged = pipeline.drain(capture == null ? day.toString() : "", send);
        var delivery = telegram.drainFor(triaged.alerts());
        var result = dayResult(day, start).put("purchases", detected.purchases()).put("new_candidates", detected.candidates())
                .put("duplicates", detected.duplicates()).put("new_signals", triaged.signals()).put("delivered", delivery.delivered())
                .put("skipped", !send && triaged.signals() > 0);
        if (capture != null) {
            result.put("index_rows", capture.indexRows()).put("form4_filings", capture.form4Filings())
                    .put("documents", capture.documents()).put("document_errors", capture.documentErrors())
                    .put("index_ms", capture.indexMs()).put("documents_ms", capture.documentsMs())
                    .put("error", capture.documentErrors() > 0 ? capture.documentErrors() + " documents not downloaded" : null);
        }
        return result;
    }

    private ObjectNode download(LocalDate day, JsonNode request, boolean failedOnly) throws IOException, InterruptedException {
        long started = System.nanoTime();
        String job = request.path("downloadId").asText();
        String key = "edgar:download:" + job + ":" + day;
        Plan plan = store.decode(store.state(key), Plan.class);
        if (plan == null) {
            var index = workflow.sec().indexFilings(day);
            var unique = new LinkedHashMap<String, Filing>();
            for (var filing : index.filings()) {
                if (unique.size() >= request.path("maxDocumentsPerDay").asInt()) {
                    break;
                }
                if (!filing.accession().isEmpty() && !filing.cik().isEmpty()) {
                    unique.putIfAbsent(filing.accession(), filing);
                }
            }
            plan = new Plan(index.rows(), index.filings().size(), elapsed(started), List.copyOf(unique.values()));
            store.writeState(key, store.encode(plan));
        }
        var outcomes = new LinkedHashMap<String, FilingProcessor.DocumentOutcome>();
        store.jdbc().query("""
                SELECT accession, error, purchases FROM filing_downloads WHERE job_id = ? AND day = ?
                """, row -> {
                    String accession = row.getString("accession");
                    outcomes.put(accession, new FilingProcessor.DocumentOutcome(accession, row.getString("error"), row.getInt("purchases")));
                }, job, day.toString());
        List<Callable<FilingProcessor.DocumentOutcome>> tasks = new ArrayList<>();
        for (var filing : plan.filings()) {
            var outcome = outcomes.get(filing.accession());
            if (failedOnly ? outcome != null && outcome.error() != null : outcome == null) {
                tasks.add(() -> downloadOne(job, day, filing));
            }
        }
        long downloadStart = System.nanoTime();
        downloadProgress(day, plan.filings().size(), outcomes.values());
        if (!tasks.isEmpty()) {
            int concurrency = Math.max(1, Math.min(tasks.size(), settings.edgar().downloadConcurrency()));
            try (var pool = Executors.newFixedThreadPool(concurrency, Thread.ofVirtual().factory())) {
                var collection = new java.util.concurrent.ExecutorCompletionService<FilingProcessor.DocumentOutcome>(pool);
                var submitted = tasks.stream().map(collection::submit).toList();
                try {
                    for (int index = 0; index < tasks.size(); index++) {
                        var row = collection.take().get();
                        outcomes.put(row.accession(), row);
                        downloadProgress(day, plan.filings().size(), outcomes.values());
                    }
                } catch (ExecutionException failure) {
                    throw new IOException("Could not finish historical download", failure.getCause());
                } finally {
                    submitted.forEach(task -> task.cancel(true));
                }
            }
        }
        int failures = (int) outcomes.values().stream().filter(row -> row.error() != null).count();
        return dayResult(day, started).put("index_rows", plan.indexRows()).put("form4_filings", plan.form4Filings())
                .put("documents", plan.filings().size()).put("document_errors", failures).put("index_ms", plan.indexMs())
                .put("documents_ms", elapsed(downloadStart)).put("purchases", outcomes.values().stream()
                        .mapToInt(FilingProcessor.DocumentOutcome::purchases).sum())
                .put("error", failures == 0 ? null : failures + " documents not downloaded");
    }

    private FilingProcessor.DocumentOutcome downloadOne(String job, LocalDate day, Filing filing)
            throws IOException, InterruptedException {
        downloadSlots.acquire();
        try {
            return fetchDocument(job, day, filing);
        } finally {
            downloadSlots.release();
        }
    }

    private FilingProcessor.DocumentOutcome fetchDocument(String job, LocalDate day, Filing filing)
            throws IOException, InterruptedException {
        List<org.outsiders.agent.rules.Purchase> rows;
        try {
            rows = AgentWorkflow.purchases(workflow.sec().downloadFiling(filing));
        } catch (IOException | IllegalArgumentException error) {
            if (error instanceof SecClient.SecException failure && failure.status() == 403) {
                throw failure;
            }
            return processor.saveDocument(job, day.toString(), filing.accession(), List.of(), Research.trim(error.getMessage(), 300));
        }
        return processor.saveDocument(job, day.toString(), filing.accession(), rows, null);
    }

    private synchronized void downloadProgress(LocalDate day, int total, java.util.Collection<FilingProcessor.DocumentOutcome> outcomes) {
        int failed = (int) outcomes.stream().filter(row -> row.error() != null).count();
        var progress = (ArrayNode) snapshot.path("download_progress");
        var entry = json.createObjectNode().put("day", day.toString()).put("total", total)
                .put("downloaded", outcomes.size() - failed).put("failed", failed).put("retrying", 0);
        for (int index = 0; index < progress.size(); index++) {
            if (entry.path("day").equals(progress.get(index).path("day"))) {
                progress.set(index, entry);
                return;
            }
        }
        progress.add(entry);
    }

    private synchronized void progress(LocalDate day) {
        snapshot.put("current_day", day.toString());
        persist();
    }

    private synchronized void saveDay(ObjectNode row) {
        var days = (ArrayNode) snapshot.path("days");
        boolean replaced = false;
        for (int index = 0; index < days.size(); index++) {
            if (days.get(index).path("day").equals(row.path("day"))) {
                days.set(index, row);
                replaced = true;
                break;
            }
        }
        if (!replaced) {
            days.add(row);
        }
        snapshot.put("completed_days", days.size()).set("last_day", row);
        persist();
    }

    private ObjectNode dayResult(LocalDate day, long start) {
        return json.createObjectNode().put("day", day.toString()).put("index_rows", 0).put("form4_filings", 0)
                .put("documents", 0).put("document_errors", 0).put("purchases", 0).put("new_candidates", 0)
                .put("new_signals", 0).put("duplicates", 0).put("delivered", 0).put("skipped", false)
                .putNull("error").put("index_ms", 0).put("documents_ms", 0).put("pipeline_ms", 0).put("total_ms", elapsed(start));
    }

    private static long elapsed(long start) {
        return (System.nanoTime() - start) / 1_000_000;
    }

    private void persist() {
        store.writeState(STATE, store.encode(json.createObjectNode().put("version", 1).set("snapshot", snapshot)));
    }

    private static LocalDate date(String value) {
        try {
            if (!value.matches("\\d{4}-\\d{2}-\\d{2}")) {
                throw new IllegalArgumentException();
            }
            return LocalDate.parse(value);
        } catch (RuntimeException invalid) {
            throw new CaptureException(400, "invalid_dates", "Choose valid filing dates.");
        }
    }
}
