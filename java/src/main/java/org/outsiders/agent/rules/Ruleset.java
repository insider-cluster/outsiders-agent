package org.outsiders.agent.rules;

import java.util.Arrays;
import java.util.List;

public enum Ruleset {
    MINIMUM_CLUSTER_SIZE("2026-12-04-min-cluster-size") {
        @Override
        String qualifyCluster(int buyers, double total, List<Purchase> qualifying) {
            return meetsMinimums(buyers, total) ? "" : null;
        }

        @Override
        boolean qualifySingle(boolean big, boolean top, boolean first, boolean jump) {
            return big && (top || first || jump);
        }
    },
    OFFICER_OR_BREADTH("2026-12-06-officer-or-breadth") {
        @Override
        String qualifyCluster(int buyers, double total, List<Purchase> qualifying) {
            if (!meetsMinimums(buyers, total)) {
                return null;
            }
            if (qualifying.stream().anyMatch(Purchase::isOfficer)) {
                return "a qualifying buyer is a reported officer";
            }
            if (buyers >= 4 && total >= 1_000_000
                    && qualifying.stream().map(Purchase::tradeDate).distinct().count() >= 2) {
                return "at least 4 buyers and $1.0M total, with qualifying purchases on at least 2 trade dates";
            }
            return null;
        }

        @Override
        boolean qualifySingle(boolean big, boolean top, boolean first, boolean jump) {
            return big && jump;
        }
    };

    public record Thresholds(int clusterDays, int minBuyCluster, int clusterMinInsiders, int minTotal,
                             int bigTrade, int stakeJumpPct, int dropPct, int expireDays, boolean singleBigEnabled) {}

    private final String id;
    private final Thresholds thresholds = new Thresholds(5, 10_000, 3, 500_000, 1_000_000, 25, 15, 10, true);

    Ruleset(String id) {
        this.id = id;
    }

    public String id() {
        return id;
    }

    public String label() {
        return switch (this) {
            case MINIMUM_CLUSTER_SIZE -> "Minimum cluster size";
            case OFFICER_OR_BREADTH -> "Officer or broader buying";
        };
    }

    public Thresholds thresholds() {
        return thresholds;
    }

    public static Ruleset byId(String id) {
        return Arrays.stream(values())
                .filter(ruleset -> ruleset.id.equals(id))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("Unknown ruleset: " + id));
    }

    boolean meetsMinimums(int buyers, double total) {
        return buyers >= thresholds.clusterMinInsiders() && total >= thresholds.minTotal();
    }

    abstract String qualifyCluster(int buyers, double total, List<Purchase> qualifying);

    abstract boolean qualifySingle(boolean big, boolean top, boolean first, boolean jump);
}
