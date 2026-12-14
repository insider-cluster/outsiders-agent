package org.outsiders.agent.runtime;

import java.io.IOException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import org.outsiders.agent.comparison.PurchaseHistory;
import org.outsiders.agent.edgar.SecClient;
import org.outsiders.agent.rules.Purchase;
import org.outsiders.agent.rules.Ruleset;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

@Service
class AgentWorkflow {
    private static final Logger LOGGER = LoggerFactory.getLogger(AgentWorkflow.class);
    static final String CHECKPOINT = "edgar:live:last-index-day";
    static final String ACTIVE_RULESET = "rules:active";
    private final AgentSettings settings;
    private final AgentStore store;
    private final FilingProcessor processor;
    private final PurchaseHistory history;
    private final CandidatePipeline pipeline;
    private final TelegramDelivery telegram;
    private final Feedback feedback;
    private final SecClient sec;
    private final int concurrency;
    // One writer per schema: activation goes through activate(), so the
    // ruleset page stays readable from cache when the DB pool is busy.
    private volatile Ruleset cachedRuleset;

    AgentWorkflow(AgentSettings settings, AgentStore store, FilingProcessor processor, PurchaseHistory history,
                  CandidatePipeline pipeline, TelegramDelivery telegram, Feedback feedback) {
        this.settings = settings;
        this.store = store;
        this.processor = processor;
        this.history = history;
        this.pipeline = pipeline;
        this.telegram = telegram;
        this.feedback = feedback;
        var edgar = settings.edgar();
        concurrency = Math.min(10, edgar.concurrency());
        this.sec = new SecClient(edgar.archivesUrl(), edgar.userAgent(), edgar.maxRps(), concurrency);
    }

    record Summary(boolean skipped, int purchases, int newCandidates, int newSignals, int duplicates, int delivered,
                   int deliveryFailures, int evaluated, int triaged, int feedbackApplied, List<String> errors) {}

    Ruleset ruleset() {
        var cached = cachedRuleset;
        if (cached != null) return cached;
        Ruleset resolved = null;
        try {
            String saved = store.state(ACTIVE_RULESET);
            if (saved != null) {
                try {
                    resolved = Ruleset.byId(saved);
                } catch (IllegalArgumentException obsolete) {
                    // Fall back to the configured baseline for a retired ruleset.
                }
            }
        } catch (RuntimeException unavailable) {
            // Database unreachable: serve the configured baseline from cache
            // instead of failing every ruleset read, including the admin page.
        }
        if (resolved == null) resolved = Ruleset.byId(settings.activeRuleset());
        cachedRuleset = resolved;
        return resolved;
    }

    void activate(Ruleset ruleset) {
        store.writeState(ACTIVE_RULESET, ruleset.id());
        cachedRuleset = ruleset;
    }

    Summary poll() throws InterruptedException, IOException {
        var errors = new ArrayList<String>();
        var before = pipeline.drain("");
        var recovery = telegram.drain(10);
        discover(errors);
        var pending = store.pendingFilings(settings.edgar().maxDocumentsPerPoll());
        var ready = download(pending, errors);
        var reports = ready.stream().flatMap(item -> item.purchases().stream()).filter(item -> item.ownership() != null).toList();
        var ruleset = ruleset();
        int purchases = 0, newCandidates = 0, duplicates = 0;
        for (var item : ready) {
            if (Thread.interrupted()) {
                throw new InterruptedException();
            }
            try {
                var result = processor.process(item, reports, ruleset);
                purchases += result.purchases();
                newCandidates += result.candidates();
                duplicates += result.duplicates();
            } catch (RuntimeException error) {
                if (Thread.currentThread().isInterrupted()) {
                    throw new InterruptedException();
                }
                LOGGER.warn("Filing analysis failed for {}: {}", item.filing().accession(), error.toString(), error);
                store.defer(item.filing().accession(), "filing_analysis_incomplete");
                errors.add("filing_analysis_incomplete");
            }
        }
        var after = pipeline.drain("");
        var delivery = telegram.drain(10);
        int evaluated = 0;
        int applied = (Integer) feedback.apply(settings.agent().feedbackHorizon()).get("applied");
        return new Summary(false, purchases, newCandidates, before.signals() + after.signals(), duplicates,
                recovery.delivered() + delivery.delivered(), recovery.failed() + delivery.failed(), evaluated,
                before.triaged() + after.triaged(), applied, errors);
    }

    private void discover(List<String> errors) throws InterruptedException {
        String atomUrl = settings.edgar().atomUrl();
        try {
            store.queue(sec.discoverLatest(atomUrl, settings.edgar().maxPages()));
        } catch (IOException | RuntimeException error) {
            errors.add("sec_feed_discovery_failed");
        }
        try {
            var end = Instant.now().minusSeconds(32 * 3600).atZone(ZoneOffset.UTC).toLocalDate();
            String last = store.state(CHECKPOINT);
            LocalDate start = last == null ? end : LocalDate.parse(last).plusDays(1);
            for (var day = start; !day.isAfter(end) && day.isBefore(start.plusDays(7)); day = day.plusDays(1)) {
                store.queue(sec.indexFilings(day).filings());
                store.writeState(CHECKPOINT, day.toString());
            }
        } catch (IOException | RuntimeException error) {
            errors.add("sec_index_reconciliation_failed");
        }
    }

    private List<AgentStore.PendingFiling> download(List<AgentStore.PendingFiling> pending, List<String> errors)
            throws InterruptedException {
        if (pending.isEmpty()) {
            return List.of();
        }
        record Download(AgentStore.PendingFiling item, String error) {}
        var tasks = new ArrayList<Callable<Download>>();
        for (var item : pending) {
            tasks.add(() -> {
                if (item.purchases() != null) {
                    return new Download(item, null);
                }
                try {
                    var rows = purchases(sec.downloadFiling(item.filing()));
                    store.stage(item.filing().accession(), rows);
                    return new Download(new AgentStore.PendingFiling(item.filing(), rows), null);
                } catch (IOException | IllegalArgumentException error) {
                    String code = error instanceof SecClient.SecException failure
                            ? "sec_http_" + failure.status() : "sec_document_failed";
                    store.defer(item.filing().accession(), code);
                    return new Download(null, item.filing().accession() + ": " + code);
                }
            });
        }
        try (var pool = Executors.newFixedThreadPool(Math.min(concurrency, tasks.size()), Thread.ofVirtual().factory())) {
            var ready = new ArrayList<AgentStore.PendingFiling>();
            for (var task : pool.invokeAll(tasks)) {
                try {
                    var downloaded = task.get();
                    if (downloaded.error() != null) {
                        errors.add(downloaded.error());
                    } else {
                        ready.add(downloaded.item());
                    }
                } catch (ExecutionException failure) {
                    if (failure.getCause() instanceof InterruptedException interrupt) {
                        throw interrupt;
                    }
                    throw new IllegalStateException("Could not stage EDGAR download", failure.getCause());
                }
            }
            return ready;
        }
    }

    static List<Purchase> purchases(List<Purchase> rows) {
        return rows.stream().filter(row -> "P".equals(row.code()) && !row.issuerCik().isEmpty()).toList();
    }

    FilingProcessor.Outcome analyze(LocalDate day, Ruleset ruleset, boolean send) {
        return processor.analyze(purchases(history.filedBetween(day, day)), ruleset, send);
    }

    SecClient sec() {
        return sec;
    }
}
