package org.outsiders.agent.market;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public final class YahooMarketData {
    public record Bar(LocalDate date, double close) {}

    private static final Duration TIMEOUT = Duration.ofSeconds(15);
    private final HttpClient client = HttpClient.newBuilder()
            .connectTimeout(TIMEOUT).followRedirects(HttpClient.Redirect.NORMAL).build();
    private final ObjectMapper json;
    private final String baseUrl;

    public YahooMarketData(ObjectMapper json, @Value("${outsiders.price-api-url}") String baseUrl) {
        this.json = json;
        this.baseUrl = baseUrl.replaceFirst("/+$", "");
    }

    public static String symbol(String ticker) {
        return ticker.strip().toUpperCase(Locale.ROOT).replace('.', '-');
    }

    public List<Bar> dailyBars(String symbol, LocalDate start, Instant end) throws IOException, InterruptedException {
        return dailyBars(symbol, start.atStartOfDay().toInstant(ZoneOffset.UTC), end, TIMEOUT, true);
    }

    public List<Bar> dailyBars(String symbol, Instant start, Instant end, Duration timeout, boolean adjustedOnly)
            throws IOException, InterruptedException {
        String encoded = URLEncoder.encode(symbol, StandardCharsets.UTF_8).replace("+", "%20");
        var url = URI.create(baseUrl + "/" + encoded + "?period1=" + start.getEpochSecond() + "&period2=" + end.getEpochSecond()
                + "&interval=1d&includeAdjustedClose=true" + (adjustedOnly ? "&events=history" : ""));
        var request = HttpRequest.newBuilder(url).timeout(timeout)
                .header("User-Agent", "Mozilla/5.0 (compatible; OutsidersAgent/0.1)")
                .header("Accept", "application/json").build();
        var response = client.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            throw new IOException("Price API HTTP " + response.statusCode());
        }
        JsonNode chart;
        try {
            chart = json.readTree(response.body()).path("chart");
        } catch (JacksonException malformed) {
            throw new IOException("Price API returned invalid JSON", malformed);
        }
        if (!chart.path("error").isMissingNode() && !chart.path("error").isNull()) {
            throw new IOException("Price API returned a chart error");
        }
        return adjustedBars(chart.path("result").path(0), adjustedOnly);
    }

    private static List<Bar> adjustedBars(JsonNode result, boolean adjustedOnly) {
        var timestamps = result.path("timestamp");
        var indicators = result.path("indicators");
        var adjusted = indicators.path("adjclose").path(0).path("adjclose");
        var raw = indicators.path("quote").path(0).path("close");
        var bars = new ArrayList<Bar>();
        for (int index = 0; index < timestamps.size(); index++) {
            var timestamp = timestamps.path(index);
            var close = adjusted.path(index);
            if (adjusted.isEmpty() || !adjustedOnly && (close.isNull() || close.isMissingNode())) {
                close = raw.path(index);
            }
            if (timestamp.isNumber() && close.isNumber() && Double.isFinite(close.doubleValue()) && close.doubleValue() > 0) {
                var date = Instant.ofEpochSecond(timestamp.longValue()).atZone(ZoneOffset.UTC).toLocalDate();
                bars.add(new Bar(date, close.doubleValue()));
            }
        }
        bars.sort(Comparator.comparing(Bar::date));
        return bars;
    }
}
