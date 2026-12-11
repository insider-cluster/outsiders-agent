package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;

class SettingsAndFeedbackTest {
    private static AgentSettings settings(Map<String, String> values) {
        var environment = new StandardEnvironment();
        var source = new java.util.HashMap<String, Object>();
        values.forEach(source::put);
        environment.getPropertySources().addFirst(new MapPropertySource("test", source));
        return new AgentSettings(environment);
    }

    @Test
    void parsesBooleanSpellingsAndRejectsOthers() {
        var settings = settings(Map.of("A", "yes", "B", "off", "C", "1", "D", "false"));
        assertTrue(settings.flag("A", false));
        assertTrue(!settings.flag("B", true));
        assertTrue(settings.flag("C", false));
        assertTrue(!settings.flag("D", true));
        assertEquals(7, settings.integer("MISSING", 7));
        assertThrows(IllegalArgumentException.class, () -> settings(Map.of("X", "maybe")).flag("X", true));
        assertThrows(NumberFormatException.class, () -> settings(Map.of("N", "abc")).integer("N", 1));
    }

    @Test
    void weightedScoreClampsAndIgnoresWeightsBelowMinimumSamples() {
        var feedback = new Feedback(null, settings(Map.of(
                "AGENT_FEEDBACK_MIN_SAMPLES", "5", "AGENT_WEIGHT_MIN", "0.5", "AGENT_WEIGHT_MAX", "2")));
        var weights = Map.of(
                "cluster", new AgentStore.Weight("cluster", 2.0, 10, "2026-01-01T00:00:00.000Z"),
                "big_trade", new AgentStore.Weight("big_trade", 2.0, 1, "2026-01-01T00:00:00.000Z"));
        // cluster counts at 2.0, big_trade is below the sample minimum and counts as 1.0: average 1.5.
        assertEquals(90, feedback.score(60, List.of("cluster", "big_trade"), weights));
        assertEquals(100, feedback.score(90, List.of("cluster"), weights));
        assertEquals(60, feedback.score(60, List.of(), weights));
        assertEquals(60, feedback.score(60, List.of("unknown"), weights));
    }
}
