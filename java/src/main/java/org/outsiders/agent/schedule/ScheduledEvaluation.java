package org.outsiders.agent.schedule;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.DayOfWeek;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.Set;

/** Evaluation trigger used by an hourly external scheduler. */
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

    public static void trigger() throws InterruptedException, IOException {
        Window window = window(Instant.now());
        if (window == null) return;
        String base = System.getenv("SPRITE_URL");
        String secret = System.getenv("POLL_SECRET");
        if (base == null || base.isBlank() || secret == null || secret.isBlank()) {
            throw new IllegalArgumentException("SPRITE_URL and POLL_SECRET are required");
        }
        if (window.waitMs() > 0) {
            System.out.printf("eval %s waiting %ds for scheduled time%n", window.session(), (window.waitMs() + 999) / 1000);
            Thread.sleep(window.waitMs());
        }
        var request = HttpRequest.newBuilder(URI.create(base).resolve("/api/eval")).timeout(Duration.ofSeconds(60))
                .header("Authorization", "Bearer " + secret).header("X-Evaluation-Session", window.session())
                .POST(HttpRequest.BodyPublishers.noBody()).build();
        try (var http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(60)).build()) {
            for (int attempt = 1; attempt <= 11; attempt++) {
                int status = 0;
                try {
                    status = http.send(request, HttpResponse.BodyHandlers.discarding()).statusCode();
                } catch (IOException noResponse) {
                    // Reuse the same session when the response was lost.
                }
                System.out.printf("eval %s http=%s attempt=%d%n", window.session(), status == 0 ? "err" : status, attempt);
                if (status == 200 || status == 202) return;
                if (status != 0 && status != 409 && status < 500) break;
                if (attempt < 11) Thread.sleep(30_000);
            }
        }
        throw new IOException("Could not start evaluation for " + window.session());
    }
}
