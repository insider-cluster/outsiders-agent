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
import org.outsiders.agent.edgar.SecClient.Filing;
import org.outsiders.agent.rules.Purchase;
import org.outsiders.agent.rules.Ruleset;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;

@Service
@Profile("agent")
class AgentWorkflow {
    static final String CHECKPOINT = "edgar:live:last-index-day";
    static final String ACTIVE_RULESET = "rules:active";
    private final AgentSettings settings;
    private final AgentStore store;
    private final FilingProcessor processor;
    private final PurchaseHistory history;
    private final CandidatePipeline pipeline;
    private final TelegramDelivery telegram;
    private final LiveEvaluation evaluations;
    private final Feedback feedback;
    private final SecClient sec;
    private final int concurrency;

    AgentWorkflow(AgentSettings settings, AgentStore store, FilingProcessor processor, PurchaseHistory history,
                  CandidatePipeline pipeline, TelegramDelivery telegram, LiveEvaluation evaluations, Feedback feedback) {
        this.settings = settings;
        this.store = store;
        this.processor = processor;
        this.history = history;
        this.pipeline = pipeline;
        this.telegram = telegram;
        this.evaluations = evaluations;
        this.feedback = feedback;
        concurrency = Math.max(1, Math.min(10, settings.integer("EDGAR_CONCURRENCY", 4)));
        this.sec = settings.mock() ? null : new SecClient(settings.get("SEC_ARCHIVES_URL", "https://www.sec.gov/Archives/"),
                settings.get("SEC_USER_AGENT", ""), settings.integer("EDGAR_MAX_RPS", 8), concurrency);
    }

    record Summary(boolean skipped, int purchases, int newCandidates, int newSignals, int duplicates, int delivered,
                   int deliveryFailures, int evaluated, int triaged, int feedbackApplied, List<String> errors) {}

    Ruleset ruleset() {
        String saved = store.state(ACTIVE_RULESET);
        if (saved != null) {
            try {
                return Ruleset.byId(saved);
            } catch (IllegalArgumentException obsolete) {
                // Fall back to the configured baseline for a retired ruleset.
            }
        }
        return Ruleset.byId(settings.get("ACTIVE_RULESET", Ruleset.MINIMUM_CLUSTER_SIZE.id()));
    }

    Summary poll() throws InterruptedException, IOException {
        if (settings.mock()) {
            return new Summary(true, 0, 0, 0, 0, 0, 0, 0, 0, 0, List.of());
        }
        var errors = new ArrayList<String>();
        var before = pipeline.drain("");
        var recovery = telegram.drain(10);
        discover(errors);
        var pending = store.pendingFilings(settings.integer("EDGAR_MAX_DOCUMENTS_PER_POLL", 100));
        var ready = download(pending, errors);
        var reports = ready.stream().flatMap(item -> item.purchases().stream()).filter(item -> item.ownership() != null).toList();
        var ruleset = ruleset();
        int purchases = 0, newCandidates = 0, duplicates = 0;
        for (var item : ready) {
            if (Thread.interrupted()) {
                throw new InterruptedException();
            }
            try {
                var result = processor.process(item, reports, ruleset, false);
                purchases += result.purchases();
                newCandidates += result.candidates();
                duplicates += result.duplicates();
            } catch (RuntimeException error) {
                if (Thread.currentThread().isInterrupted()) {
                    throw new InterruptedException();
                }
                store.defer(item.filing().accession(), "filing_analysis_incomplete");
                errors.add("filing_analysis_incomplete");
            }
        }
        var after = pipeline.drain("");
        var delivery = telegram.drain(10);
        int evaluated = 0;
        int applied = (Integer) feedback.apply(settings.integer("AGENT_FEEDBACK_HORIZON", 20)).get("applied");
        return new Summary(false, purchases, newCandidates, before.signals() + after.signals(), duplicates,
                recovery.delivered() + delivery.delivered(), recovery.failed() + delivery.failed(), evaluated,
                before.triaged() + after.triaged(), applied, errors);
    }

    private void discover(List<String> errors) throws InterruptedException {
        String atomUrl = settings.get("SEC_ATOM_URL", "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&output=atom&count=100");
        try {
            store.queue(sec.discoverLatest(atomUrl, settings.integer("EDGAR_MAX_PAGES", 10)));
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

    void seed() throws IOException, InterruptedException {
        if (!settings.mock()) {
            return;
        }
        if (store.jdbc().queryForObject("SELECT EXISTS (SELECT 1 FROM signals)", Boolean.class)) {
            return;
        }
        var day = LocalDate.now(ZoneOffset.UTC);
        var demo = List.of(
                example(day.minusDays(4), "0001-26-000001", "0001234567", "Acme Robotics Corp.", "ACMR",
                        "0007654321", "Jane Q. Doe", "Chief Executive Officer", true, 3000, 60_000),
                example(day.minusDays(3), "0001-26-000002", "0001234567", "Acme Robotics Corp.", "ACMR",
                        "0007654322", "Marco Rossi", "", true, 2800, 40_000),
                example(day.minusDays(2), "0001-26-000003", "0001234567", "Acme Robotics Corp.", "ACMR",
                        "0007654323", "Lin Chen", "Chief Financial Officer", false, 3200, 50_000),
                example(day.minusDays(1), "0001-26-000004", "0009876543", "Nova Grid Systems Inc.", "NOVA",
                        "0007654330", "Paolo Bianchi", "Chief Financial Officer", false, 12_000, 100_000));
        for (var row : demo) {
            var filing = new Filing("4", row.accession(), row.issuerCik(), row.filed(), "");
            store.queue(List.of(filing));
            store.stage(filing.accession(), List.of(row));
            processor.process(new AgentStore.PendingFiling(filing, List.of(row)), List.of(), ruleset(), true);
        }
        pipeline.drain("");
        telegram.drain(10);
        evaluations.evaluate(10);
        feedback.apply(settings.integer("AGENT_FEEDBACK_HORIZON", 20));
    }

    private static Purchase example(LocalDate day, String accession, String cik, String issuer, String ticker,
                                    String ownerCik, String owner, String title, boolean director, double shares, double after) {
        String role = title.isEmpty() ? "Director" : title + (director ? ", Director" : "");
        return new Purchase(accession, day.toString(), cik, issuer, ticker, ownerCik, owner, role, title, director,
                !title.isEmpty(), false, day.toString(), "P", shares, 100, "A", after, null, false, "US", shares * 100,
                Math.round(shares / (after - shares) * 1000) / 10.0);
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
