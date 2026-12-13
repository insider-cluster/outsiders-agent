package org.outsiders.agent.rules;

import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.Arrays;
import java.util.regex.Pattern;
import java.util.List;

public enum Ruleset {
    MINIMUM_CLUSTER_SIZE("2026-12-04-min-cluster-size", "Minimum cluster size"),
    OFFICER_OR_BREADTH("2026-12-06-officer-or-breadth", "Officer or broader buying"),
    EXECUTIVE_PURCHASES("2026-12-07-executive-purchases", "Discretionary CEO/CFO purchases", 100_000, 25, 10, 4),
    CEO_CFO_LARGE_BUY("2026-12-07-ceo-cfo-large-buy", "Large CEO/CFO stake increase", 250_000, 5, 5, 5),
    FILING_SPEED("2026-12-07-filing-speed-signal", "Fast-filed discretionary purchase", 500_000, 0, 10, 2),
    SKIN_IN_THE_GAME("2026-12-07-skin-in-the-game", "Skin in the game", 250_000, 25, 10, 5);

    private static final Pattern CHIEF = Pattern.compile(
            "(?i)\\b(?:c\\.?[ef]\\.?o|chief\\s+(?:executive|financial)\\s+officer)\\b");
    private static final Pattern COMMON = Pattern.compile("(?i)\\b(?:common (?:stock|shares?)|ordinary shares?)\\b");
    private static final Pattern EXCLUDED = Pattern.compile("(?i)\\b(?:warrants?|options?|units?|convertible|restricted stock)\\b");

    public record Thresholds(int clusterDays, int minBuyCluster, int clusterMinInsiders, int minTotal,
                             int bigTrade, int stakeJumpPct, int dropPct, int expireDays, boolean singleBigEnabled) {}

    private final String id;
    private final String label;
    private final Thresholds thresholds;
    private final int maxLag;

    Ruleset(String id, String label) {
        this(id, label, 1_000_000, 25, 10, -1);
    }

    Ruleset(String id, String label, int amount, int stake, int expiry, int maxLag) {
        this.id = id;
        this.label = label;
        this.maxLag = maxLag;
        this.thresholds = new Thresholds(5, 10_000, 3, 500_000, amount, stake, 15, expiry, true);
    }

    public String id() { return id; }
    public String label() { return label; }
    public int maxLag() { return maxLag; }
    public boolean singleOnly() { return maxLag >= 0; }

    public Thresholds thresholds() {
        return thresholds;
    }

    public static Ruleset byId(String id) {
        return Arrays.stream(values())
                .filter(ruleset -> ruleset.id.equals(id))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("Unknown ruleset: " + id));
    }

    String qualifyCluster(int buyers, double total, List<Purchase> qualifying) {
        if (singleOnly() || buyers < thresholds.clusterMinInsiders() || total < thresholds.minTotal()) return null;
        if (this == MINIMUM_CLUSTER_SIZE) return "";
        if (qualifying.stream().anyMatch(Purchase::isOfficer)) return "a qualifying buyer is a reported officer";
        if (buyers >= 4 && total >= 1_000_000
                && qualifying.stream().map(Purchase::tradeDate).distinct().count() >= 2) {
            return "at least 4 buyers and $1.0M total, with qualifying purchases on at least 2 trade dates";
        }
        return null;
    }

    boolean eligible(Purchase p) {
        if (!singleOnly()) return true;
        if (!"P".equals(p.code()) || !"A".equals(p.acquiredDisposed()) || p.plan10b51()
                || p.filed() == null || p.tradeDate() == null || !Double.isFinite(p.value())
                || p.value() < thresholds.bigTrade()) return false;
        try {
            long lag = LocalDate.parse(p.filed()).toEpochDay() - LocalDate.parse(p.tradeDate()).toEpochDay();
            return lag >= 0 && lag <= maxLag;
        } catch (DateTimeParseException invalid) {
            return false;
        }
    }

    boolean qualifySingle(Purchase p, boolean big, boolean top, boolean first, boolean jump) {
        if (!big) return false;
        return switch (this) {
            case MINIMUM_CLUSTER_SIZE -> top || first || jump;
            case OFFICER_OR_BREADTH, SKIN_IN_THE_GAME -> jump;
            case FILING_SPEED -> true;
            case EXECUTIVE_PURCHASES -> chief(p) && directCommon(p.ownership());
            case CEO_CFO_LARGE_BUY -> {
                double before = p.sharesAfter() - p.shares();
                yield chief(p) && before > 0 && p.shares() / before >= thresholds.stakeJumpPct() / 100.0;
            }
        };
    }

    private static boolean chief(Purchase p) {
        return p.isOfficer() && p.officerTitle() != null && CHIEF.matcher(p.officerTitle()).find();
    }

    private static boolean directCommon(Purchase.Ownership ownership) {
        return ownership != null && "D".equals(ownership.type()) && ownership.security() != null
                && COMMON.matcher(ownership.security()).find() && !EXCLUDED.matcher(ownership.security()).find();
    }
}
