package org.outsiders.agent.comparison;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.outsiders.agent.rules.DetectionRules;
import org.outsiders.agent.rules.Purchase;
import org.outsiders.agent.rules.Ruleset;
import org.outsiders.agent.rules.Signal;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RulesetComparison {
    public record Horizon(int horizon, int comparable, @JsonProperty("avg_excess") Double averageExcess) {}

    public record Result(String ruleset, List<Signal> signals, List<ComparisonReturns.ReturnRow> returns,
                         int coverage, List<Horizon> horizons) {}

    public record Comparison(LocalDate from, LocalDate to, int purchases, List<Result> results,
                             @JsonProperty("return_through") LocalDate returnThrough) {}

    private static final List<Horizon> EMPTY_HORIZONS =
            List.of(new Horizon(20, 0, null), new Horizon(40, 0, null), new Horizon(60, 0, null));

    private final PurchaseHistory history;
    private final DetectionRules detection;

    public RulesetComparison(PurchaseHistory history, DetectionRules detection) {
        this.history = history;
        this.detection = detection;
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public Comparison compare(LocalDate from, LocalDate to, List<Ruleset> rulesets) {
        var runs = rulesets.stream().map(Run::new).toList();
        var histories = new HashMap<String, List<Purchase>>();
        var observed = new HashMap<String, List<Purchase>>();
        String currentDay = null;
        int purchases = 0;
        var inRange = history.filedBetween(from, to);
        // Bound each issuer's cached history to the trade-date window this
        // comparison can inspect (cluster window + 366d first-buy lookback);
        // the filed<=to bound drops filings outside the comparison range.
        int lookback = Math.max(366, rulesets.stream()
                .mapToInt(ruleset -> ruleset.thresholds().clusterDays()).max().orElse(0));
        var boundsByIssuer = new HashMap<String, LocalDate[]>();
        for (var purchase : inRange) {
            if (purchase.issuerCik().isEmpty()) {
                continue;
            }
            var end = isoDate(purchase.tradeDate());
            if (end == null) {
                continue;
            }
            var windowFrom = end.minusDays(lookback);
            var bounds = boundsByIssuer.get(purchase.issuerCik());
            if (bounds == null) {
                boundsByIssuer.put(purchase.issuerCik(), new LocalDate[]{windowFrom, end});
            } else {
                if (windowFrom.isBefore(bounds[0])) {
                    bounds[0] = windowFrom;
                }
                if (end.isAfter(bounds[1])) {
                    bounds[1] = end;
                }
            }
        }
        for (var purchase : inRange) {
            if (!"P".equals(purchase.code()) || purchase.issuerCik().isEmpty()) {
                continue;
            }
            LocalDate filingDay = filingDay(purchase.filed());
            if (filingDay == null) {
                continue;
            }
            if (!purchase.filed().equals(currentDay)) {
                currentDay = purchase.filed();
                observed.clear();
            }
            purchases++;
            String issuer = purchase.issuerCik();
            var asOf = observed.computeIfAbsent(issuer, key -> {
                var issuerHistory = histories.computeIfAbsent(key, cik -> {
                    var bounds = boundsByIssuer.get(cik);
                    return bounds == null ? history.forIssuer(cik)
                            : history.forIssuerBetween(cik, bounds[0].toString(), bounds[1].toString(), to.toString());
                });
                var prior = new ArrayList<Purchase>();
                for (var row : issuerHistory) {
                    if (!row.filed().isEmpty() && row.filed().compareTo(purchase.filed()) < 0) {
                        prior.add(row);
                    }
                }
                return prior;
            });
            asOf.add(purchase);
            for (var run : runs) {
                run.consider(detection.evaluate(purchase, asOf, run.ruleset, filingDay, run.state));
            }
        }
        return new Comparison(from, to, purchases, runs.stream().map(Run::result).toList(), null);
    }

    private static LocalDate isoDate(String value) {
        if (value == null || !value.matches("\\d{4}-\\d{2}-\\d{2}")) {
            return null;
        }
        try {
            return LocalDate.parse(value);
        } catch (RuntimeException error) {
            return null;
        }
    }

    private static LocalDate filingDay(String value) {
        try {
            LocalDate day = LocalDate.parse(value);
            return day.toString().equals(value) ? day : null;
        } catch (DateTimeParseException invalidLegacyDate) {
            // The TypeScript comparison queries only exact ISO calendar days.
            return null;
        }
    }

    private static final class Run {
        private final Ruleset ruleset;
        private final Map<String, DetectionRules.CorrelationState> state = new HashMap<>();
        private final Map<String, Signal> events = new LinkedHashMap<>();

        Run(Ruleset ruleset) {
            this.ruleset = ruleset;
        }

        void consider(DetectionRules.Decision decision) {
            if (decision != null && events.putIfAbsent(decision.signal().eventId(), decision.signal()) == null) {
                state.put(decision.stateKey(), decision.state());
            }
        }

        Result result() {
            return new Result(ruleset.id(), List.copyOf(events.values()), List.of(), events.size(), EMPTY_HORIZONS);
        }
    }
}
