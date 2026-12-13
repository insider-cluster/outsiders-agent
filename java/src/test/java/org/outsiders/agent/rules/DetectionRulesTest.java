package org.outsiders.agent.rules;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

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

    @Test
    void singleBigTradeNeedsTopRoleFirstBuyOrStakeJump() {
        var executive = purchase("s1", "09", "Chief", DATE, 1_200_000, true, null);
        var decision = evaluate(executive, List.of(), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of());
        assertNotNull(decision);
        assertEquals("single_usa", decision.signal().kind());

        var plain = purchase("s2", "10", "Plain", DATE, 1_200_000, false, null);
        assertNotNull(evaluate(plain, List.of(), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of()));
        var previous = purchase("s0", "10", "Plain", "2026-06-01", 1_200_000, false, null);
        // Not first in 12 months, no top role and no stake jump: large alone is not enough
        // when a recent purchase by the same owner exists.
        assertNull(evaluate(plain, List.of(previous), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of()));
    }

    @Test
    void stakeJumpQualifiesSingleTradeUnderBreadthRuleset() {
        double shares = 200_000;
        var jumper = new Purchase("s3", DATE, "1234", "Acme", "ACMR", "11", "Jumper", "Director", "",
                true, false, false, DATE, "P", shares, 10, "A", shares + 100_000, null, false, "US", 2_000_000, null);
        assertNotNull(evaluate(jumper, List.of(), Ruleset.OFFICER_OR_BREADTH, Map.of()));
        assertNull(evaluate(jumper, List.of(), Ruleset.OFFICER_OR_BREADTH,
                Map.of(jumper.singleStateKey(), new DetectionRules.CorrelationState(1, NOW))));
    }

    @Test
    void priceDropAddsReasonAndScore() {
        var base = evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of());
        var dropped = rules.evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE, NOW, Map.of(), List.of(), -20.0);
        assertNotNull(base);
        assertNotNull(dropped);
        assertEquals(base.signal().score() + 10, dropped.signal().score());
        assertTrue(dropped.signal().reasons().stream().anyMatch(r -> r.contains("stock drop")));
        assertTrue(dropped.signal().reasonCodes().contains("price_drop"));
    }

    @Test
    void nonUsAndMissingIssuerAreIgnored() {
        var foreign = new Purchase("x1", DATE, "1234", "Acme", "ACMR", "20", "Foreign", "Director", "",
                true, false, false, DATE, "P", 20_000, 100, "A", 100_000, null, false, "DE", 2_000_000, null);
        assertNull(evaluate(foreign, List.of(), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of()));
    }

    @Test
    void buyerBelowPerInsiderFloorDoesNotJoinCluster() {
        var small = purchase("a4", "04", "Small", DATE, 5_000, false, null);
        var decision = evaluate(small, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of());
        assertNull(decision);
    }

    @Test
    void signalSerializesWithStableSnakeCaseNames() throws Exception {
        var decision = evaluate(third, List.of(first, second), Ruleset.MINIMUM_CLUSTER_SIZE, Map.of());
        assertNotNull(decision);
        String json = tools.jackson.databind.json.JsonMapper.builder().build().writeValueAsString(decision.signal());
        assertTrue(json.contains("\"event_id\""));
        assertTrue(json.contains("\"ruleset\":{\"id\":\"2026-12-04-min-cluster-size\",\"settings\":{\"clusterDays\":5"));
        assertTrue(json.contains("\"reason_codes\""));
        assertTrue(json.contains("\"total_value\":500000"));
    }

    @Test
    void executiveRequiresDirectCommonEquityAndRejectsLateOrInvalidDates() {
        var rule = Ruleset.EXECUTIVE_PURCHASES;
        var direct = new Purchase.Ownership("D", "", "Class A Common Stock");
        var buy = buy("Chief Financial Officer", 100_000, 50_000, "2026-12-05", false, direct);
        var result = evaluate(buy, List.of(first, second, third), rule, Map.of());
        assertNotNull(result);
        assertTrue(result.signal().reasonCodes().contains("single_big"));
        assertTrue(!result.signal().reasonCodes().contains("big_trade"));
        for (var ownership : List.of(new Purchase.Ownership("I", "", "Common Stock"),
                new Purchase.Ownership("D", "", "Warrant for common shares"))) {
            assertNull(evaluate(buy.withOwnership(ownership), List.of(), rule, Map.of()));
        }
        for (String filed : List.of("2026-12-06", "2026-11-30", "2026-11-31")) {
            assertNull(evaluate(buy("CEO", 100_000, 0, filed, false, direct), List.of(), rule, Map.of()));
        }
        assertNull(evaluate(buy("COO", 100_000, 0, DATE, false, direct), List.of(), rule, Map.of()));
    }

    @Test
    void stakeRulesDistinguishChiefsFromOtherInsidersAndRequirePriorShares() {
        var chief = Ruleset.CEO_CFO_LARGE_BUY;
        var stake = Ruleset.SKIN_IN_THE_GAME;
        var five = buy("CFO", 250_000, 50_000, "2026-12-06", false, null);
        assertNotNull(evaluate(five, List.of(), chief, Map.of()));
        assertNull(evaluate(five, List.of(), stake, Map.of()));
        assertNull(evaluate(buy("CEO", 250_000, 50_001, DATE, false, null), List.of(), chief, Map.of()));
        var quarter = buy("COO", 250_000, 10_000, DATE, false, null);
        assertNotNull(evaluate(quarter, List.of(), stake, Map.of()));
        assertNull(evaluate(quarter, List.of(), chief, Map.of()));
        for (var rule : List.of(chief, stake)) {
            assertNull(evaluate(buy("CEO", 250_000, 0, DATE, false, null), List.of(), rule, Map.of()));
        }
    }

    @Test
    void filingSpeedUsesCalendarDaysAndAllNewScreensExcludePlans() {
        var fast = Ruleset.FILING_SPEED;
        assertNotNull(evaluate(buy("", 500_000, 0, "2026-12-03", false, null), List.of(), fast, Map.of()));
        assertNull(evaluate(buy("", 500_000, 0, "2026-12-04", false, null), List.of(), fast, Map.of()));
        assertNull(evaluate(buy("", 499_999, 0, DATE, false, null), List.of(), fast, Map.of()));
        var plan = buy("CEO", 500_000, 10_000, DATE, true, new Purchase.Ownership("D", "", "Common Stock"));
        for (var rule : Ruleset.values()) {
            if (rule.singleOnly()) assertNull(evaluate(plan, List.of(first, second, third), rule, Map.of()));
        }
    }

    private static Purchase buy(String title, double amount, double before, String filed, boolean plan,
                                Purchase.Ownership ownership) {
        double shares = amount / 100;
        return new Purchase("buy", filed, "1234", "Acme", "ACMR", "09", "Buyer", "Officer", title,
                false, !title.isEmpty(), false, DATE, "P", shares, 100, "A", before + shares, ownership,
                plan, "US", amount, null);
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
