package org.outsiders.agent.runtime;

import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.Comparator;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.ArrayList;
import java.util.HashMap;
import org.outsiders.agent.edgar.SecClient.Filing;
import org.outsiders.agent.comparison.PurchaseHistory;
import org.outsiders.agent.rules.DetectionRules;
import org.outsiders.agent.rules.Purchase;
import org.outsiders.agent.rules.Ruleset;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("agent")
public class FilingProcessor {
    record Outcome(int purchases, int candidates, int duplicates) {}
    record DocumentOutcome(String accession, String error, int purchases) {}

    private final AgentStore store;
    private final PurchaseHistory history;
    private final DetectionRules rules;
    private final Feedback feedback;
    private final PriceEnrichment prices;

    FilingProcessor(AgentStore store, PurchaseHistory history, DetectionRules rules, Feedback feedback, PriceEnrichment prices) {
        this.store = store;
        this.history = history;
        this.rules = rules;
        this.feedback = feedback;
        this.prices = prices;
    }

    @Transactional
    public Outcome process(AgentStore.PendingFiling filing, List<Purchase> batch, Ruleset ruleset) {
        if (!store.lockFiling(filing.filing().accession())) {
            return new Outcome(0, 0, filing.purchases().size());
        }
        store.insertPurchases(filing.purchases());
        var result = detect(filing.purchases(), batch, ruleset, true, false);
        store.completeFiling(filing.filing());
        return result;
    }

    @Transactional
    public Outcome analyze(List<Purchase> rows, Ruleset ruleset, boolean send) {
        return detect(rows, rows, ruleset, send, true);
    }

    @Transactional
    public Outcome replay(List<Purchase> rows, List<Filing> filings, Ruleset ruleset, boolean force, boolean send) {
        var groups = new LinkedHashMap<String, List<Purchase>>();
        for (var row : rows) {
            String key = row.accession().isEmpty() ? "accessionless:" + row.ownerCik() + ":" + row.tradeDate() : row.accession();
            groups.computeIfAbsent(key, ignored -> new ArrayList<>()).add(row);
        }
        int candidates = 0, duplicates = 0;
        for (var group : groups.entrySet()) {
            var sql = store.jdbc();
            String accession = group.getKey();
            if (force) {
                sql.update("DELETE FROM seen_filings WHERE accession = ?", accession);
            }
            if (sql.queryForObject("SELECT EXISTS (SELECT 1 FROM seen_filings WHERE accession=?)", Boolean.class, accession)) {
                duplicates += group.getValue().size();
                continue;
            }
            store.insertPurchases(group.getValue());
            var decision = detect(group.getValue(), rows, ruleset, send, false);
            candidates += decision.candidates();
            duplicates += decision.duplicates();
            var row = group.getValue().getFirst();
            var filing = filings.stream().filter(item -> accession.equals(item.accession())).findFirst()
                    .orElse(new Filing("4", accession, row.issuerCik(), row.filed(), ""));
            store.completeFiling(filing);
        }
        return new Outcome(rows.size(), candidates, duplicates);
    }

    @Transactional
    public DocumentOutcome saveDocument(String job, String day, String accession, List<Purchase> rows, String error) {
        var sql = store.jdbc();
        if (sql.update("""
                INSERT INTO filing_downloads(job_id, day, accession, error, purchases) VALUES (?, ?, ?, ?, 0)
                ON CONFLICT (job_id, day, accession) DO UPDATE SET error = EXCLUDED.error
                WHERE filing_downloads.error IS NOT NULL
                """, job, day, accession, error) == 0) {
            int previous = sql.queryForObject("""
                    SELECT purchases FROM filing_downloads WHERE job_id = ? AND day = ? AND accession = ?
                    """, Integer.class, job, day, accession);
            return new DocumentOutcome(accession, null, previous);
        }
        int purchases = store.insertPurchases(rows);
        if (purchases > 0) {
            sql.update("UPDATE filing_downloads SET purchases = ? WHERE job_id = ? AND day = ? AND accession = ?",
                    purchases, job, day, accession);
        }
        return new DocumentOutcome(accession, error, purchases);
    }

    // Detection only inspects the cluster window plus the same owner's previous
    // purchase (first-buy is decided by a >365d gap), and mirror detection needs
    // an equal tradeDate. Fetch exactly that union instead of downloading the
    // issuer's whole history for every purchase.
    private static final int HISTORY_LOOKBACK_DAYS = 366;

    private static LocalDate isoDate(String value) {
        if (value == null || !value.matches("\\d{4}-\\d{2}-\\d{2}")) {
            return null;
        }
        try {
            return LocalDate.parse(value);
        } catch (DateTimeParseException error) {
            return null;
        }
    }

    private Outcome detect(List<Purchase> rows, List<Purchase> batch, Ruleset ruleset, boolean send, boolean asOf) {
        int matched = 0;
        int duplicates = 0;
        var weights = feedback.index();
        var sorted = rows.stream().sorted(Comparator.comparing(Purchase::tradeDate)).toList();
        int lookback = Math.max(HISTORY_LOOKBACK_DAYS, ruleset.thresholds().clusterDays());
        int clusterDays = ruleset.thresholds().clusterDays();
        // Bounded detection reads, cached per batch on their exact query key
        // (identical for multi-line filings by the same owner).
        var historyCache = new HashMap<String, List<Purchase>>();
        for (var purchase : sorted) {
            List<Purchase> prior;
            var end = isoDate(purchase.tradeDate());
            if (end != null) {
                String windowFrom = end.minusDays(clusterDays).toString();
                String lookbackFrom = end.minusDays(lookback).toString();
                String windowTo = end.toString();
                String filedBound = asOf ? purchase.filed() : null;
                String key = String.join("|", purchase.issuerCik(), purchase.ownerCik(), purchase.ownerName(),
                        windowFrom, lookbackFrom, windowTo, filedBound == null ? "" : filedBound);
                var fetched = historyCache.computeIfAbsent(key, ignored -> history.forDetection(
                        purchase.issuerCik(), purchase.ownerCik(), purchase.ownerName(),
                        windowFrom, windowTo, lookbackFrom, filedBound));
                prior = fetched.stream()
                        .filter(row -> (row.tradeDate().compareTo(windowFrom) >= 0
                                        && row.tradeDate().compareTo(windowTo) <= 0)
                                || (row.ownerKey().equals(purchase.ownerKey())
                                        && row.tradeDate().compareTo(lookbackFrom) >= 0
                                        && row.tradeDate().compareTo(windowTo) <= 0))
                        .toList();
            } else {
                prior = history.forIssuer(purchase.issuerCik());
            }
            if (asOf) {
                prior = prior.stream().filter(row -> !row.filed().isEmpty() && row.filed().compareTo(purchase.filed()) <= 0).toList();
            }
            var now = Instant.now();
            var state = store.correlation(purchase);
            var decision = rules.evaluate(purchase, prior, ruleset, now, state, batch, null);
            if (decision == null) {
                continue;
            }
            var signal = decision.signal();
            if (mirrorAlreadyConsidered(purchase, prior, signal.kind(), signal.ticker())) {
                duplicates++;
                continue;
            }
            Double price = prices.change(signal.ticker());
            if (price != null) {
                decision = rules.evaluate(purchase, prior, ruleset, now, state, batch, price);
                signal = decision.signal();
            }
            int weighted = feedback.score(signal.score(), signal.reasonCodes(), weights);
            if (store.candidate(decision, purchase, weighted, send)) {
                matched++;
            } else {
                duplicates++;
            }
        }
        return new Outcome(rows.size(), matched, duplicates);
    }

    private boolean mirrorAlreadyConsidered(Purchase direct, List<Purchase> prior, String kind, String ticker) {
        if (!"single_usa".equals(kind) || direct.ownership() == null || !"D".equals(direct.ownership().type())) {
            return false;
        }
        for (var row : prior) {
            if (DetectionRules.isIndirectReportOf(row, direct)) {
                String id = AgentStore.hash(String.join("|", "single", ticker, row.ownerKey(), row.tradeDate()));
                boolean duplicate = store.priorEvent(id).filter(event ->
                        DetectionRules.secUrl(row).equals(event.path("sec_url").asText())
                                && row.value() == event.path("trigger_value").asDouble()).isPresent();
                if (duplicate) {
                    return true;
                }
            }
        }
        return false;
    }
}
