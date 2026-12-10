package org.outsiders.agent.runtime;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import org.springframework.context.annotation.Profile;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

@Component
@Profile("agent")
public class AgentSettings {
    private static final DateTimeFormatter ISO_MILLIS = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
    private final Environment environment;

    AgentSettings(Environment environment) {
        this.environment = environment;
    }

    public String get(String name, String fallback) {
        String value = environment.getProperty(name);
        return value == null || value.isBlank() ? fallback : value.strip();
    }

    public int integer(String name, int fallback) {
        return Integer.parseInt(get(name, Integer.toString(fallback)));
    }

    public double decimal(String name, double fallback) {
        return Double.parseDouble(get(name, Double.toString(fallback)));
    }

    public boolean flag(String name, boolean fallback) {
        return switch (get(name, Boolean.toString(fallback)).toLowerCase(java.util.Locale.ROOT)) {
            case "true", "1", "yes", "on" -> true;
            case "false", "0", "no", "off" -> false;
            default -> throw new IllegalArgumentException("Invalid boolean for " + name);
        };
    }

    public boolean mock() {
        return flag("MOCK_MODE", true);
    }

    public static String timestamp(Instant now) {
        return ISO_MILLIS.format(now);
    }

    public static String now() {
        return timestamp(Instant.now());
    }
}
