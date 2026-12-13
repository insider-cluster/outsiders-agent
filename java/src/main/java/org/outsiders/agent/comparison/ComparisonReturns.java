package org.outsiders.agent.comparison;

import java.io.IOException;
import java.time.Instant;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import org.outsiders.agent.market.YahooMarketData;
import org.outsiders.agent.market.YahooMarketData.Bar;
import org.outsiders.agent.rules.Signal;
import org.springframework.stereotype.Component;

@Component
public final class ComparisonReturns {
    public record ReturnRow(String eventId, String ticker, int horizon, LocalDate filingDate, LocalDate entryDate,
                            double entryPrice, double returnPct, double spyReturnPct, double excessPct,
                            String source, String evaluatedAt) {}

    private static final List<Integer> HORIZONS = List.of(20, 40, 60);
    private final YahooMarketData market;

    public ComparisonReturns(YahooMarketData market) {
        this.market = market;
    }

    public RulesetComparison.Comparison evaluate(RulesetComparison.Comparison comparison, LocalDate through)
            throws IOException, InterruptedException {
        String evaluatedAt = through + "T23:59:59.999Z";
        Instant now = Instant.parse(evaluatedAt);
        var benchmark = market.dailyBars("SPY", comparison.from(), now).stream()
                .filter(bar -> !bar.date().isAfter(through)).toList();
        var results = new ArrayList<RulesetComparison.Result>();
        for (var run : comparison.results()) {
            var returns = new ArrayList<ReturnRow>();
            for (var signal : run.signals()) {
                try {
                    returns.addAll(evaluate(signal, through, now, evaluatedAt, benchmark));
                } catch (IOException error) {
                    throw new IOException("Return data unavailable for " + signal.ticker(), error);
                }
            }
            var horizons = new ArrayList<RulesetComparison.Horizon>();
            for (int horizon : HORIZONS) {
                var rows = returns.stream().filter(row -> row.horizon() == horizon).toList();
                double sum = 0;
                for (var row : rows) {
                    sum += row.excessPct();
                }
                horizons.add(new RulesetComparison.Horizon(horizon, rows.size(), rows.isEmpty() ? null : sum / rows.size()));
            }
            results.add(new RulesetComparison.Result(run.ruleset(), run.signals(), returns, run.coverage(), horizons));
        }
        return new RulesetComparison.Comparison(comparison.from(), comparison.to(), comparison.purchases(), results, through);
    }

    private List<ReturnRow> evaluate(Signal signal, LocalDate through, Instant now, String evaluatedAt, List<Bar> benchmark)
            throws IOException, InterruptedException {
        String symbol = YahooMarketData.symbol(signal.ticker());
        if (symbol.isEmpty() || symbol.equals("N/A") || signal.filingDate() == null) {
            return List.of();
        }
        LocalDate filed = LocalDate.parse(signal.filingDate());
        if (!filed.isBefore(through)) {
            return List.of();
        }
        int entry = 0;
        while (entry < benchmark.size() && benchmark.get(entry).date().isBefore(filed)) {
            entry++;
        }
        if (entry + HORIZONS.getFirst() >= benchmark.size()) {
            return List.of();
        }

        return calculate(signal, filed, entry, benchmark, market.dailyBars(symbol, filed, now), evaluatedAt, "yahoo");
    }

    public static List<ReturnRow> calculate(Signal signal, LocalDate filed, int entry, List<Bar> benchmark,
                                            List<Bar> stock, String evaluatedAt, String source) {
        if (entry < 0 || entry >= benchmark.size()) {
            return List.of();
        }
        var closes = new HashMap<LocalDate, Double>();
        for (var bar : stock) {
            closes.put(bar.date(), bar.close());
        }
        var benchmarkEntry = benchmark.get(entry);
        Double entryPrice = closes.get(benchmarkEntry.date());
        if (entryPrice == null) {
            return List.of();
        }
        var returns = new ArrayList<ReturnRow>();
        for (int horizon : HORIZONS) {
            if (entry + horizon >= benchmark.size()) {
                break;
            }
            var exit = benchmark.get(entry + horizon);
            Double exitPrice = closes.get(exit.date());
            if (exitPrice != null) {
                double signalReturn = round(exitPrice / entryPrice - 1);
                double benchmarkReturn = round(exit.close() / benchmarkEntry.close() - 1);
                returns.add(new ReturnRow(signal.eventId(), signal.ticker(), horizon, filed, benchmarkEntry.date(),
                        entryPrice, signalReturn, benchmarkReturn, round(signalReturn - benchmarkReturn), source, evaluatedAt));
            }
        }
        return returns;
    }

    private static double round(double number) {
        return Math.round(number * 1_000_000) / 1_000_000.0;
    }
}
