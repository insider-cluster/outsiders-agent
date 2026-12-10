package org.outsiders.agent.runtime;

import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.regex.Pattern;
import org.outsiders.agent.market.YahooMarketData;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("agent")
class PriceEnrichment {
    private static final Pattern SYMBOL = Pattern.compile("[A-Za-z0-9^=.\\-]{1,12}");
    private record Entry(Double change, Instant expiry) {}
    private final HashMap<String, Entry> cache = new HashMap<>();
    private final Object lookupLock = new Object();
    private final YahooMarketData market;
    private final AgentSettings settings;
    private final ObjectMapper json;
    private Instant breakerUntil = Instant.EPOCH;
    private int requests, hits, failures, consecutive;
    private Double lastChange;
    private String lastError;

    PriceEnrichment(YahooMarketData market, AgentSettings settings, ObjectMapper json) {
        this.market = market;
        this.settings = settings;
        this.json = json;
    }

    private boolean enabled() {
        return !settings.mock() && settings.flag("PRICE_ENRICH_ENABLED", true);
    }

    synchronized ObjectNode status() {
        return json.createObjectNode().put("enabled", enabled()).put("requests", requests).put("cache_hits", hits)
                .put("failures", failures).put("consecutive_failures", consecutive).put("cached_tickers", cache.size())
                .put("breaker_open_until", breakerUntil.isAfter(Instant.now()) ? AgentSettings.timestamp(breakerUntil) : null)
                .put("last_error", lastError).put("last_change1m", lastChange);
    }

    Double change(String ticker) {
        if (!enabled() || !SYMBOL.matcher(ticker.strip()).matches()) {
            return null;
        }
        String symbol = YahooMarketData.symbol(ticker);
        synchronized (lookupLock) {
            var now = Instant.now();
            synchronized (this) {
                if (now.isBefore(breakerUntil)) {
                    return null;
                }
                var saved = cache.get(symbol);
                if (saved != null && now.isBefore(saved.expiry())) {
                    hits++;
                    return saved.change();
                }
                requests++;
            }
            return fetch(symbol, now);
        }
    }

    private Double fetch(String symbol, Instant now) {
        Double value = null;
        try {
            var bars = market.dailyBars(symbol, now.minus(Duration.ofDays(45)), now,
                    Duration.ofMillis(settings.integer("PRICE_TIMEOUT_MS", 8000)), false);
            if (bars.size() > 1) {
                var reference = bars.get(Math.max(0, bars.size() - 1 - 21));
                value = Math.round((bars.getLast().close() / reference.close() - 1) * 10_000) / 100.0;
            }
        } catch (IOException | IllegalArgumentException unavailable) {
            synchronized (this) {
                failures++;
                consecutive++;
                lastError = "price_error";
                if (consecutive >= 5) {
                    breakerUntil = Instant.now().plusSeconds(300);
                }
                cache.put(symbol, new Entry(null, Instant.now().plusSeconds(60)));
            }
            return null;
        } catch (InterruptedException stop) {
            Thread.currentThread().interrupt();
            throw new java.util.concurrent.CancellationException("Price enrichment interrupted");
        }
        synchronized (this) {
            consecutive = 0;
            lastChange = value;
            int ttl = value == null ? 60 : settings.integer("PRICE_CACHE_TTL_SECONDS", 900);
            cache.put(symbol, new Entry(value, Instant.now().plusSeconds(ttl)));
        }
        return value;
    }
}
