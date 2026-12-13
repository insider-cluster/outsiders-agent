package org.outsiders.agent.rules;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.Collator;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;

@Component
public final class DetectionRules {
    private static final List<String> TOP_ROLES =
            List.of("ceo", "chief executive", "cfo", "chief financial", "president", "chair");
    private static final Pattern ISO_DATE = Pattern.compile("\\d{4}-\\d{2}-\\d{2}");
    private static final Pattern HOLDER = Pattern.compile(
            "^(?:held\\s+)?(?:indirectly\\s+)?(?:through|by)\\s+(.+)$", Pattern.CASE_INSENSITIVE);
    private static final DateTimeFormatter SHORT_DATE = DateTimeFormatter.ofPattern("dd MMM uuuu", Locale.US);
    private static final DateTimeFormatter TIMESTAMP = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    public record CorrelationState(int count, Instant expiresAt) {}

    public record Decision(Signal signal, String stateKey, CorrelationState state, double total) {}

    public Decision evaluate(Purchase purchase, List<Purchase> history, Ruleset ruleset,
                             LocalDate filingDay, Map<String, CorrelationState> states) {
        return evaluate(purchase, history, ruleset, Instant.parse(filingDay + "T23:59:59.999Z"), states, List.of(), null);
    }

    public Decision evaluate(Purchase purchase, List<Purchase> history, Ruleset ruleset, Instant now,
                             Map<String, CorrelationState> states, List<Purchase> batchReports, Double change1m) {
        if (!purchase.market().isEmpty() && !"US".equalsIgnoreCase(purchase.market())
                || purchase.issuerCik().isEmpty() || !ruleset.eligible(purchase)) {
            return null;
        }

        var threshold = ruleset.thresholds();
        LocalDate endDate = ISO_DATE.matcher(purchase.tradeDate()).matches()
                ? LocalDate.parse(purchase.tradeDate()) : now.atZone(ZoneOffset.UTC).toLocalDate();
        var reported = new ArrayList<>(history.stream().filter(row -> !samePurchase(row, purchase))
                .map(row -> withBatchOwnership(row, batchReports)).toList());
        reported.add(purchase);
        var direct = java.util.stream.Stream.concat(reported.stream(), batchReports.stream())
                .filter(row -> hasOwnership(row, "D")).toList();
        if (isMirror(purchase, direct)) {
            return null;
        }
        var all = reported.stream().filter(row -> !isMirror(row, direct)).toList();
        String start = endDate.minusDays(threshold.clusterDays()).toString();
        String end = endDate.toString();
        var window = all.stream().filter(row -> "P".equals(row.code()) && row.issuerCik().equals(purchase.issuerCik())
                && row.tradeDate().compareTo(start) >= 0 && row.tradeDate().compareTo(end) <= 0).toList();
        var qualifying = window.stream().filter(row -> row.value() >= threshold.minBuyCluster()).toList();
        var buyers = buyers(window, qualifying);
        int count = buyers.size();
        double total = 0;
        for (var buyer : buyers) {
            total += buyer.value();
        }
        String clusterReason = ruleset.qualifyCluster(count, total, qualifying);
        boolean cluster = clusterReason != null;

        String role = (purchase.role() + " " + purchase.officerTitle()).toLowerCase(Locale.ROOT);
        boolean top = TOP_ROLES.stream().anyMatch(role::contains);
        String previous = all.stream().filter(row -> "P".equals(row.code())
                        && row.issuerCik().equals(purchase.issuerCik()) && row.ownerKey().equals(purchase.ownerKey())
                        && row.tradeDate().compareTo(end) < 0)
                .map(Purchase::tradeDate).max(String::compareTo).orElse(null);
        boolean first = previous == null || daysSince(previous, endDate) > 365;
        Double stakeChange = stakeChange(purchase);
        boolean jump = threshold.stakeJumpPct() > 0 && stakeChange != null && Double.isFinite(stakeChange) && stakeChange >= threshold.stakeJumpPct();
        double value = Double.isFinite(purchase.value()) ? purchase.value() : purchase.shares() * purchase.price();
        boolean big = value >= threshold.bigTrade();
        if (!cluster && !(threshold.singleBigEnabled() && ruleset.qualifySingle(purchase, big, top, first, jump))) {
            return null;
        }

        String stateKey = cluster ? "cluster:" + purchase.issuerKey() : purchase.singleStateKey();
        var state = states.get(stateKey);
        if (state != null && !state.expiresAt().isBefore(now) && (!cluster || state.count() >= count)) {
            return null;
        }

        var reasons = new ArrayList<String>();
        var codes = new ArrayList<String>();
        if (cluster) {
            reason(reasons, codes, "cluster of " + count + " insiders buying in the last "
                    + threshold.clusterDays() + " days", "cluster");
            if (!clusterReason.isEmpty()) {
                reasons.add(clusterReason);
            }
        } else {
            reason(reasons, codes, "single purchase of " + money(value) + " by a relevant insider", "single_big");
        }
        if (first) {
            reason(reasons, codes, "first purchase in at least 12 months", "first_buy_12m");
        }
        if (jump) {
            reason(reasons, codes, "personal stake increased +" + fixed(stakeChange, 1) + "%", "stake_jump");
        }
        if (value >= 1_000_000) {
            reason(reasons, codes, "purchase above $1 million", "big_trade");
        }
        if (top) {
            reason(reasons, codes, "company leadership is buying", "top_role");
        }
        boolean drop = change1m != null && change1m <= -threshold.dropPct();
        if (drop) {
            reason(reasons, codes, "buying after a " + fixed(change1m, 1) + "% stock drop in the last month", "price_drop");
        }

        String ticker = purchase.ticker().toUpperCase(Locale.ROOT);
        var idParts = new ArrayList<String>();
        if (cluster) {
            idParts.addAll(List.of("cluster", ticker, String.valueOf(threshold.clusterDays())));
            buyers.stream().map(buyer -> fallback(buyer.ownerCik(), buyer.ownerName()))
                    .distinct().sorted().forEach(idParts::add);
        } else {
            idParts.addAll(List.of("single", ticker, purchase.ownerKey(), end));
        }
        String issuer = fallback(purchase.issuerName(), purchase.issuerCik());
        String title = ticker.isEmpty() ? issuer : "$" + ticker + " · " + issuer;
        String accession = buyers.stream().map(Signal.Member::accession)
                .reduce(purchase.accession(), (a, b) -> a.compareTo(b) >= 0 ? a : b);
        int score = Math.min(100, score(total, count, top, jump, first) + (drop ? 10 : 0));
        var signal = new Signal(eventId(idParts), new Signal.AppliedRuleset(ruleset.id(), threshold),
                TIMESTAMP.format(now), cluster ? "cluster_usa" : "single_usa", "sec_form4", "US", "USD",
                ticker, purchase.issuerCik(), issuer, threshold.clusterDays(), count, cents(total),
                threshold.clusterMinInsiders(), threshold.minTotal(), purchase.ownerName(), cents(value),
                buyers, reasons, codes, score, score >= 70 ? "HIGH" : score >= 45 ? "MEDIUM" : "LOW", title,
                summary(cluster, threshold.clusterDays(), purchase.ownerName(), issuer, end, total, value, buyers, reasons),
                accession, fallback(purchase.filed(), null), secUrl(purchase), end);
        return new Decision(signal, stateKey, new CorrelationState(count, now.plus(threshold.expireDays(), ChronoUnit.DAYS)), total);
    }

    private static Purchase withBatchOwnership(Purchase row, List<Purchase> batchReports) {
        if (row.ownership() != null) {
            return row;
        }
        return batchReports.stream().filter(report -> samePurchase(row, report)).map(Purchase::ownership)
                .filter(java.util.Objects::nonNull).findFirst().map(row::withOwnership).orElse(row);
    }

    private static boolean samePurchase(Purchase a, Purchase b) {
        return a.accession().equals(b.accession()) && a.ownerCik().equals(b.ownerCik())
                && a.tradeDate().equals(b.tradeDate()) && a.code().equals(b.code())
                && a.shares() == b.shares() && a.price() == b.price() && a.sharesAfter() == b.sharesAfter();
    }

    private static boolean hasOwnership(Purchase row, String type) {
        return row.ownership() != null && type.equals(row.ownership().type());
    }

    private static boolean isMirror(Purchase indirect, List<Purchase> directReports) {
        return directReports.stream().anyMatch(direct -> isIndirectReportOf(indirect, direct));
    }

    public static boolean isIndirectReportOf(Purchase indirect, Purchase direct) {
        if (!hasOwnership(indirect, "I") || !hasOwnership(direct, "D")) {
            return false;
        }
        var holder = HOLDER.matcher(indirect.ownership().nature().strip());
        String security = indirect.ownership().security().strip();
        if (!holder.matches() || security.isEmpty() || indirect.accession().isEmpty()
                || indirect.shares() <= 0 || indirect.price() <= 0 || indirect.sharesAfter() <= 0) {
            return false;
        }
        String name = normalizedOwnerName(holder.group(1));
        return !direct.accession().isEmpty()
                && !indirect.accession().equals(direct.accession()) && !indirect.ownerKey().equals(direct.ownerKey())
                && name.equals(normalizedOwnerName(direct.ownerName()))
                && security.equalsIgnoreCase(direct.ownership().security().strip())
                && indirect.issuerCik().equals(direct.issuerCik()) && indirect.tradeDate().equals(direct.tradeDate())
                && indirect.code().equals(direct.code()) && indirect.acquiredDisposed().equals(direct.acquiredDisposed())
                && indirect.shares() == direct.shares() && indirect.price() == direct.price()
                && indirect.sharesAfter() == direct.sharesAfter();
    }

    private static String normalizedOwnerName(String name) {
        return name.replaceFirst("(?U)\\s+\\(\\+\\d+\\)$", "").toLowerCase(Locale.ROOT)
                .replaceAll("[.,]", "").strip().replaceAll("(?U)\\s+", " ");
    }

    private static List<Signal.Member> buyers(List<Purchase> window, List<Purchase> qualifying) {
        var keys = qualifying.stream().map(Purchase::ownerKey).collect(Collectors.toSet());
        var members = new LinkedHashMap<String, Buyer>();
        for (var row : window) {
            String key = row.ownerKey();
            if (keys.contains(key)) {
                members.computeIfAbsent(key, ignored -> new Buyer(row)).add(row);
            }
        }
        var collator = Collator.getInstance(Locale.US);
        return members.values().stream().map(Buyer::member)
                .sorted(Comparator.comparingDouble(Signal.Member::value).reversed()
                        .thenComparing(Signal.Member::ownerCik, collator::compare)).toList();
    }

    private static final class Buyer {
        private final String ownerCik;
        private Purchase latest;
        private double total;

        Buyer(Purchase first) {
            ownerCik = first.ownerCik();
            latest = first;
        }

        void add(Purchase row) {
            total += row.value();
            int dateOrder = row.tradeDate().compareTo(latest.tradeDate());
            if (dateOrder > 0 || dateOrder == 0 && row.accession().compareTo(latest.accession()) > 0) {
                latest = row;
            }
        }

        Signal.Member member() {
            return new Signal.Member(ownerCik, latest.ownerName(), latest.role(), cents(total),
                    latest.tradeDate(), latest.accession());
        }
    }

    private static long daysSince(String date, LocalDate end) {
        try {
            return ChronoUnit.DAYS.between(LocalDate.parse(date), end);
        } catch (java.time.format.DateTimeParseException invalidLegacyDate) {
            return Long.MAX_VALUE;
        }
    }

    private static Double stakeChange(Purchase purchase) {
        if (purchase.stakeChangePct() != null) {
            return purchase.stakeChangePct();
        }
        double before = purchase.sharesAfter() - purchase.shares();
        return before <= 0 ? null : jsRound(purchase.shares() / before * 1000) / 10;
    }

    private static double jsRound(double number) {
        double floor = Math.floor(number);
        return number - floor >= 0.5 ? floor + 1 : floor;
    }

    private static double cents(double amount) {
        return jsRound(amount * 100) / 100;
    }

    private static int score(double total, int count, boolean top, boolean jump, boolean first) {
        int score = 15;
        for (int floor : new int[] {200_000, 500_000, 1_000_000}) {
            if (total >= floor) {
                score += 10;
            }
        }
        if (count >= 2) {
            score += 25 + Math.min(10, 5 * (count - 2));
        }
        return Math.min(100, score + (top ? 15 : 0) + (jump ? 10 : 0) + (first ? 5 : 0));
    }

    private static void reason(List<String> reasons, List<String> codes, String text, String code) {
        reasons.add(text);
        codes.add(code);
    }

    private static String fallback(String value, String fallback) {
        return value.isEmpty() ? fallback : value;
    }

    private static String eventId(List<String> parts) {
        try {
            var digest = MessageDigest.getInstance("SHA-1");
            return HexFormat.of().formatHex(digest.digest(String.join("|", parts).getBytes(StandardCharsets.UTF_8)), 0, 16);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-1 is required for compatibility with existing event IDs", impossible);
        }
    }

    public static String secUrl(Purchase purchase) {
        String cik = purchase.issuerCik().strip().replaceFirst("^0+", "");
        String accession = purchase.accession().strip();
        if (cik.isEmpty() || accession.isEmpty()) {
            return "";
        }
        return "https://www.sec.gov/Archives/edgar/data/" + cik + "/"
                + accession.replace("-", "") + "/" + accession + ".txt";
    }

    private static String summary(boolean cluster, int days, String owner, String issuer, String end,
                                  double total, double value, List<Signal.Member> members, List<String> reasons) {
        var lines = new ArrayList<String>();
        if (cluster) {
            lines.add(members.size() + " insiders at " + issuer + " bought shares in the " + days
                    + " days through " + shortDate(end) + ", for " + money(total) + " in total.");
        } else {
            lines.add(fallback(owner, "An insider") + " bought shares of " + issuer + " for " + money(value) + ".");
        }
        members.stream().limit(8).map(member -> "• " + member.ownerName() + " - "
                + fallback(member.role(), "insider") + ": " + money(member.value())
                + " (last purchase " + shortDate(member.lastDate()) + ")").forEach(lines::add);
        if (members.size() > 8) {
            lines.add("…and " + (members.size() - 8) + " more");
        }
        lines.add("Why it matters: " + String.join("; ", reasons));
        return String.join("\n", lines);
    }

    public static String shortDate(String date) {
        if (date.length() >= 10) {
            try {
                return SHORT_DATE.format(LocalDate.parse(date.substring(0, 10))).replace("Sep ", "Sept ");
            } catch (java.time.format.DateTimeParseException ignored) {
                return date;
            }
        }
        return date;
    }

    public static String money(double value) {
        if (value >= 1e9) {
            return "$" + fixed(value / 1e9, 1) + "B";
        }
        if (value >= 1e6) {
            return "$" + fixed(value / 1e6, 1) + "M";
        }
        if (value >= 1e3) {
            return "$" + fixed(value / 1e3, 0) + "k";
        }
        return "$" + fixed(value, 0);
    }

    private static String fixed(double value, int decimals) {
        return Double.isFinite(value) ? new BigDecimal(value).setScale(decimals, RoundingMode.HALF_UP).toPlainString()
                : Double.toString(value);
    }
}
