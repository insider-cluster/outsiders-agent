package org.outsiders.agent.runtime;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.io.IOException;
import java.time.LocalDate;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import org.outsiders.agent.comparison.ComparisonReturns;
import org.outsiders.agent.comparison.RulesetComparison;
import org.outsiders.agent.rules.Ruleset;
import org.outsiders.agent.rules.Signal;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.stereotype.Service;

@Service
@RegisterReflectionForBinding(ComparisonService.Report.class)
class ComparisonService {
    record Report(LocalDate from, LocalDate to, int purchases, @JsonProperty("return_through") LocalDate through,
                  @JsonProperty("price_errors") boolean priceErrors, List<Summary> results) {}
    record Summary(String ruleset, String label, int signals, long clusters, long singles, long exclusive,
                   List<RulesetComparison.Horizon> horizons, List<Recent> recent) {}
    record Recent(String ticker, String issuer, String filed, String kind, @JsonProperty("sec_url") String secUrl) {}

    private final AtomicBoolean comparing = new AtomicBoolean();
    private final RulesetComparison comparator;
    private final ComparisonReturns returns;

    ComparisonService(RulesetComparison comparator, ComparisonReturns returns) {
        this.comparator = comparator;
        this.returns = returns;
    }

    Optional<Report> compare(LocalDate from, LocalDate to, LocalDate through, List<Ruleset> ids) throws InterruptedException {
        if (!comparing.compareAndSet(false, true)) return Optional.empty();
        try {
            var comparison = comparator.compare(from, to, ids);
            boolean failed = false;
            if (through != null) {
                try {
                    comparison = returns.evaluate(comparison, through);
                } catch (IOException unavailable) {
                    failed = true;
                }
            }
            var counts = new HashMap<String, Integer>();
            comparison.results().stream().flatMap(row -> row.signals().stream())
                    .forEach(signal -> counts.merge(key(signal), 1, Integer::sum));
            var summaries = comparison.results().stream().map(run -> summarize(run, counts)).toList();
            return Optional.of(new Report(from, to, comparison.purchases(), through, failed, summaries));
        } finally {
            comparing.set(false);
        }
    }

    private static Summary summarize(RulesetComparison.Result run, Map<String, Integer> counts) {
        var signals = run.signals();
        long clusters = signals.stream().filter(signal -> "cluster_usa".equals(signal.kind())).count();
        long exclusive = signals.stream().filter(signal -> counts.get(key(signal)) == 1).count();
        var recent = signals.reversed().stream().limit(10).map(s -> new Recent(
                s.ticker(), s.issuerName(), s.filingDate(), s.kind(), s.secUrl())).toList();
        return new Summary(run.ruleset(), Ruleset.byId(run.ruleset()).label(), signals.size(), clusters,
                signals.size() - clusters, exclusive, run.horizons(), recent);
    }

    private static String key(Signal signal) { return signal.eventId() + ":" + signal.filingDate(); }
}
