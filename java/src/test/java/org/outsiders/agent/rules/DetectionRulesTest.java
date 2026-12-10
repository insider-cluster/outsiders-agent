package org.outsiders.agent.rules;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class DetectionRulesTest {
    private static final Instant NOW = Instant.parse("2026-12-01T20:00:00Z");
    private static final String DATE = "2026-12-01";
    private final DetectionRules rules = new DetectionRules();
    private final Purchase first = purchase("a1", "01", "Jane Doe", DATE, 200_000, false, null);
    private final Purchase second = purchase("a2", "02", "Second", DATE, 200_000, false, null);
    private final Purchase third = purchase("a3", "03", "Third", DATE, 100_000, false, null);

    @Test
    void clusterAtThresholdHasStableIdRegardlessOfHistoryOrder() {
        var result = evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of());
        var reordered = evaluate(third, List.of(second, first), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of());
        assertNotNull(result);
        assertNotNull(reordered);
        assertEquals("606be9855ec29c4ccff6899cfa2878c4", result.signal().eventId());
        assertEquals(result.signal().eventId(), reordered.signal().eventId());
        assertEquals(500_000, result.signal().totalValue());
    }

    @Test
    void officerOrBreadthRequiresQualifyingOfficerOrFourBuyersAcrossTwoDates() {
        assertNull(evaluate(third, List.of(first, second), Ruleset.OFFICER_OR_BREADTH, Map.of()));
        var officer = purchase("a3", "03", "Third", DATE, 100_000, true, null);
        assertNotNull(evaluate(officer, List.of(first, second), Ruleset.OFFICER_OR_BREADTH, Map.of()));
        var fourth = purchase("a4", "04", "Fourth", DATE, 500_000, false, null);
        assertNull(evaluate(fourth, List.of(first, second, third), Ruleset.OFFICER_OR_BREADTH, Map.of()));
        var earlier = purchase("a1", "01", "Jane Doe", "2026-11-30", 200_000, false, null);
        assertNotNull(evaluate(fourth, List.of(earlier, second, third), Ruleset.OFFICER_OR_BREADTH, Map.of()));
    }

    @Test
    void cooldownAllowsNewInsiderOrExpiredState() {
        String key = "cluster:cik:1234";
        assertNull(evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE,
                Map.of(key, new DetectionRules.CorrelationState(3, NOW))));
        assertNotNull(evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE,
                Map.of(key, new DetectionRules.CorrelationState(2, NOW))));
        assertNotNull(evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE,
                Map.of(key, new DetectionRules.CorrelationState(3, NOW.minusMillis(1)))));
    }

    @Test
    void indirectMirrorDoesNotCountAsAnotherBuyer() {
        var direct = first.withOwnership(new Purchase.Ownership("D", "", "Common stock"));
        var mirror = purchase("a4", "04", "Holding LLC", DATE, 200_000, false,
                new Purchase.Ownership("I", "Held through Jane Doe", "Common stock"));
        assertNull(evaluate(second, List.of(direct, mirror), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of()));
        assertNotNull(evaluate(third, List.of(direct, mirror, second), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of()));
    }

    private DetectionRules.Decision evaluate(Purchase purchase, List<Purchase> history, Ruleset ruleset,
                                               Map<String, DetectionRules.CorrelationState> states) {
        return rules.evaluate(purchase, history, ruleset, NOW, states, List.of(), null);
    }

    private static Purchase purchase(String accession, String owner, String name, String date, double amount,
                                     boolean officer, Purchase.Ownership ownership) {
        double shares = amount / 100;
        return new Purchase(accession, date, "1234", "Acme", "ACMR", owner, name, "Director", "",
                true, officer, false, date, "P", shares, 100, "A", shares + 100_000, ownership,
                false, "US", amount, null);
    }
}
