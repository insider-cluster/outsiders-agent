package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.BindException;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.support.ResourcePropertySource;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.env.MapPropertySource;

class SettingsAndFeedbackTest {
    static AgentSettings settings(Map<String, String> values) {
        var environment = new StandardEnvironment();
        var sources = environment.getPropertySources();
        sources.remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
        sources.remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
        sources.addFirst(new MapPropertySource("test", new java.util.HashMap<>(values)));
        try {
            sources.addLast(new ResourcePropertySource(new ClassPathResource("application.properties")));
        } catch (java.io.IOException missing) {
            throw new AssertionError(missing);
        }
        return Binder.get(environment).bind("outsiders", AgentSettings.class).get();
    }

    @Test
    void parsesBooleanSpellingsAndRejectsOthers() {
        var settings = settings(Map.of("AGENT_ENABLED", "yes", "SCHEDULER_ENABLED", "off",
                "PRICE_ENRICH_ENABLED", "1", "AGENT_FEEDBACK_ENABLED", "false", "AGENT_FEEDBACK_MIN_SAMPLES", ""));
        assertTrue(settings.agent().enabled());
        assertTrue(!settings.jobs().schedulerEnabled());
        assertTrue(settings.prices().enabled());
        assertTrue(!settings.agent().feedbackEnabled());
        assertEquals(5, settings.agent().feedbackMinSamples());
        assertThrows(BindException.class, () -> settings(Map.of("AGENT_ENABLED", "maybe")));
        assertThrows(BindException.class, () -> settings(Map.of("EDGAR_CONCURRENCY", "abc")));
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
