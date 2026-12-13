package org.outsiders.agent.schedule;

import java.time.DayOfWeek;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.Set;

/** Reference NYSE calendar for the external scheduler parity checks. */
public final class ScheduledEvaluation {
    private static final ZoneId EASTERN = ZoneId.of("America/New_York");
    // NYSE core equities calendar (including observed holidays).
    private static final Set<String> HOLIDAYS = Set.of(
            "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
            "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
            "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
            "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
            "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19",
            "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25");
    private static final Set<String> EARLY_CLOSES = Set.of("2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24");

    public record Window(String session, long waitMs) {}

    private ScheduledEvaluation() {}

    public static Window window(Instant now) {
        var eastern = now.atZone(EASTERN);
        LocalDate date = eastern.toLocalDate();
        String session = date.toString();
        if (date.getYear() < 2026 || date.getYear() > 2028) {
            throw new IllegalArgumentException("NYSE calendar does not cover " + session);
        }
        if (date.getDayOfWeek() == DayOfWeek.SATURDAY || date.getDayOfWeek() == DayOfWeek.SUNDAY || HOLIDAYS.contains(session)) {
            return null;
        }
        int hour = EARLY_CLOSES.contains(session) ? 16 : 19;
        Instant target = date.atTime(LocalTime.of(hour, 0)).atZone(EASTERN).toInstant();
        long wait = Duration.between(now, target).toMillis();
        if (wait > 65 * 60_000L || wait < -75 * 60_000L) {
            return null;
        }
        return new Window(session, Math.max(0, wait));
    }

}
