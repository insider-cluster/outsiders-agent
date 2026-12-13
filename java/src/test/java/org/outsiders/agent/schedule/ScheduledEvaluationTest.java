package org.outsiders.agent.schedule;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.time.Instant;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class ScheduledEvaluationTest {
    @ParameterizedTest
    @CsvSource({
            "2026-11-27T20:30:00Z, 2026-11-27, 1800000",
            "2026-11-30T23:25:00Z, 2026-11-30, 2100000",
            "2027-06-23T23:20:00Z, 2027-06-23, 0"
    })
    void schedulesThreeHoursAfterLocalMarketClose(String instant, String session, long waitMs) {
        assertEquals(new ScheduledEvaluation.Window(session, waitMs), ScheduledEvaluation.window(Instant.parse(instant)));
    }

    @ParameterizedTest
    @ValueSource(strings = {"2026-11-26T23:45:00Z", "2026-11-28T23:45:00Z", "2026-11-30T15:00:00Z"})
    void skipsHolidaysWeekendsAndTicksOutsideTheWindow(String instant) {
        assertNull(ScheduledEvaluation.window(Instant.parse(instant)));
    }

    @Test
    void rejectsDatesOutsideThePublishedCalendar() {
        assertThrows(IllegalArgumentException.class,
                () -> ScheduledEvaluation.window(Instant.parse("2029-01-03T23:00:00Z")));
    }
}
