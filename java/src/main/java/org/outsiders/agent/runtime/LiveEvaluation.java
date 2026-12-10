package org.outsiders.agent.runtime;

import java.io.IOException;
import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import tools.jackson.databind.node.ObjectNode;
import org.outsiders.agent.comparison.ComparisonReturns;
import org.outsiders.agent.market.YahooMarketData;
import org.outsiders.agent.market.YahooMarketData.Bar;
import org.outsiders.agent.rules.Signal;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;

@Service
@Profile("agent")
class LiveEvaluation {
    record Outcome(int written, int failed, int missing, int notDue, int notEligible) {}
    private final AgentStore store;
    private final AgentSettings settings;
    private final YahooMarketData market;

    LiveEvaluation(AgentStore store, AgentSettings settings, YahooMarketData market) {
        this.store = store;
        this.settings = settings;
        this.market = market;
    }

    Outcome evaluate(int limit) throws IOException, InterruptedException {
        boolean mock = settings.mock();
        var now = Instant.now();
        var eastern = now.atZone(ZoneId.of("America/New_York"));
        var completed = eastern.toLocalDate().minusDays(eastern.getHour() < 16 ? 1 : 0);
        String source = mock ? "synthetic" : "yahoo";
        var sql = store.jdbc();
        var signals = sql.query("""
                WITH signal_filings AS (
                    SELECT event_id, payload, generated_at, eval_checked_at, synthetic,
                        CASE WHEN payload::jsonb->>'sec_url' LIKE '%/__________-__-______.txt'
                        THEN LEFT(RIGHT(payload::jsonb->>'sec_url', 24), 20)
                        ELSE payload::jsonb->>'accession' END AS trigger_accession
                    FROM signals WHERE status IN ('alert', 'watchlist') AND UPPER(TRIM(ticker)) NOT IN ('', 'N/A')
                ), signals_with_dates AS (
                    SELECT s.*, COALESCE(NULLIF(s.payload::jsonb->>'filing_date', ''), NULLIF(f.filed, ''),
                        (SELECT MAX(NULLIF(p.filed, '')) FROM purchases p WHERE p.accession=s.trigger_accession)) AS filing_date
                    FROM signal_filings s LEFT JOIN seen_filings f ON f.accession=s.trigger_accession
                )
                SELECT s.payload, s.filing_date FROM signals_with_dates s
                WHERE (? OR (s.synthetic = 0 AND s.filing_date < ?))
                AND (SELECT COUNT(*) FROM evals e WHERE e.event_id = s.event_id AND e.source = ?
                    AND e.horizon IN (20, 40, 60)
                    AND (e.source = 'synthetic' OR e.filing_date = s.filing_date)) < 3
                ORDER BY s.eval_checked_at ASC NULLS FIRST, COALESCE(s.filing_date, s.generated_at), s.event_id LIMIT ?
                """, (r, n) -> {
                    var payload = (ObjectNode) store.tree(r.getString("payload"));
                    String filed = r.getString("filing_date");
                    if (filed != null && !filed.isEmpty()) {
                        payload.put("filing_date", filed);
                    }
                    return store.decode(store.encode(payload), Signal.class);
                }, mock, completed.toString(), source, limit);
        if (signals.isEmpty()) {
            return new Outcome(0, 0, 0, 0, 0);
        }
        List<Bar> benchmark = List.of();
        if (!mock) {
            var start = signals.stream().map(LiveEvaluation::filingDay).filter(java.util.Objects::nonNull)
                    .min(LocalDate::compareTo).orElse(null);
            if (start != null) {
                benchmark = market.dailyBars("SPY", start, now).stream().filter(bar -> !bar.date().isAfter(completed)).toList();
            }
        }
        int written = 0, failed = 0, missing = 0, notDue = 0, notEligible = 0;
        String evaluatedAt = AgentSettings.timestamp(now);
        for (var signal : signals) {
            try {
                String symbol = YahooMarketData.symbol(signal.ticker());
                LocalDate filed = filingDay(signal);
                if (filed == null && mock) {
                    filed = LocalDate.parse(signal.generatedAt().substring(0, 10));
                }
                if (filed == null || symbol.isEmpty() || "N/A".equals(symbol)) {
                    notEligible++;
                    continue;
                }
                List<Bar> spy = mock ? synthetic("SPY", filed) : benchmark;
                int entry = 0;
                while (entry < spy.size() && spy.get(entry).date().isBefore(filed)) {
                    entry++;
                }
                if (entry >= spy.size()) {
                    missing++;
                    continue;
                }
                if (entry + 20 >= spy.size()) {
                    notDue++;
                    continue;
                }
                var present = Set.copyOf(sql.queryForList("""
                        SELECT horizon FROM evals WHERE event_id = ? AND source = ?
                        AND filing_date IS NOT DISTINCT FROM ?
                        """, Integer.class, signal.eventId(), source, signal.filingDate()));
                var stock = mock ? synthetic(signal.ticker(), filed) : market.dailyBars(symbol, filed, now);
                var rows = ComparisonReturns.calculate(signal, filed, entry, spy, stock, evaluatedAt, source);
                long due = 0;
                for (int horizon : new int[] {20, 40, 60}) {
                    if (entry + horizon < spy.size() && !present.contains(horizon)) {
                        due++;
                    }
                }
                var pending = rows.stream().filter(row -> !present.contains(row.horizon())).toList();
                for (var row : pending) {
                    written += sql.update("""
                            INSERT INTO evals (event_id, ticker, horizon, filing_date, entry_date, entry_price,
                                return_pct, spy_return_pct, excess_pct, source, evaluated_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT (event_id, horizon) DO UPDATE SET filing_date = EXCLUDED.filing_date,
                                entry_date = EXCLUDED.entry_date, entry_price = EXCLUDED.entry_price,
                                return_pct = EXCLUDED.return_pct, spy_return_pct = EXCLUDED.spy_return_pct,
                                excess_pct = EXCLUDED.excess_pct, source = EXCLUDED.source, evaluated_at = EXCLUDED.evaluated_at
                            """, row.eventId(), row.ticker(), row.horizon(), signal.filingDate(), row.entryDate().toString(),
                            row.entryPrice(), row.returnPct(), row.spyReturnPct(), row.excessPct(), row.source(), row.evaluatedAt());
                }
                if (pending.size() < due) {
                    missing++;
                } else if (due == 0) {
                    notDue++;
                }
            } catch (IOException | IllegalArgumentException unavailable) {
                failed++;
            } finally {
                if (!mock) {
                    sql.update("UPDATE signals SET eval_checked_at = ? WHERE event_id = ?", evaluatedAt, signal.eventId());
                }
            }
        }
        return new Outcome(written, failed, missing, notDue, notEligible);
    }

    private static LocalDate filingDay(Signal signal) {
        try {
            return signal.filingDate() == null ? null : LocalDate.parse(signal.filingDate().substring(0, 10));
        } catch (java.time.format.DateTimeParseException | IndexOutOfBoundsException invalid) {
            return null;
        }
    }

    private static List<Bar> synthetic(String symbol, LocalDate start) {
        int seed = 0;
        for (char character : symbol.toUpperCase(Locale.ROOT).toCharArray()) {
            seed = seed * 31 + character;
        }
        int state = seed == 0 ? 1 : seed;
        long unsignedSeed = Integer.toUnsignedLong(seed);
        boolean benchmark = "SPY".equalsIgnoreCase(symbol);
        double drift = benchmark ? 0.0004 : (unsignedSeed % 7 - 2) * 0.0006;
        double close = 40 + unsignedSeed % 180;
        var bars = new ArrayList<Bar>();
        for (LocalDate date = start.plusDays(1); bars.size() < 100; date = date.plusDays(1)) {
            if (date.getDayOfWeek() == DayOfWeek.SATURDAY || date.getDayOfWeek() == DayOfWeek.SUNDAY) {
                continue;
            }
            state = state * 1_664_525 + 1_013_904_223;
            double shock = (Integer.toUnsignedLong(state) / (double) 0xffffffffL - 0.5) * (benchmark ? 0.008 : 0.024);
            close = Math.max(1, close * (1 + drift + shock));
            bars.add(new Bar(date, Math.round(close * 10_000) / 10_000.0));
        }
        return bars;
    }
}
