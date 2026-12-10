package org.outsiders.agent.runtime;

import tools.jackson.databind.JsonNode;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("agent")
class SignalMemory {
    private static final Pattern TOKEN = Pattern.compile("[a-z0-9]{2,}");
    private final AgentHttp http;
    private final String endpoint;
    private final Map<String, String> headers;
    record Similar(String eventId, String ticker, int score, String generatedAt) {}

    SignalMemory(AgentSettings settings, AgentHttp http) {
        this.http = http;
        String key = settings.get("PINECONE_API_KEY", "");
        String host = settings.get("PINECONE_HOST", "");
        String connection = settings.get("PINECONE_CONNECTION_ID", "");
        String index = settings.get("PINECONE_INDEX", "");
        if (settings.mock()) {
            endpoint = "";
            headers = Map.of();
        } else if (!key.isEmpty() && !host.isEmpty()) {
            endpoint = "https://" + host.replaceFirst("^https?://", "").replaceFirst("/+$", "");
            headers = Map.of("Api-Key", key);
        } else {
            endpoint = connection.isEmpty() || index.isEmpty() ? ""
                    : settings.get("SPRITES_GATEWAY_URL", "https://api.sprites.dev/v1/gateway").replaceFirst("/+$", "")
                    + "/pinecone/" + encode(connection) + "/indexes/" + encode(index);
            headers = Map.of();
        }
    }

    boolean enabled() {
        return !endpoint.isEmpty();
    }

    List<Similar> find(JsonNode event) throws InterruptedException {
        if (!enabled()) return List.of();
        var results = new ArrayList<Similar>();
        try {
            var body = http.post(endpoint + "/query", headers, Map.of("vector", embedding(event), "topK", 3,
                    "includeMetadata", true, "namespace", "signals"), Duration.ofSeconds(10));
            for (var match : body.path("matches")) {
                String id = match.path("id").asText("");
                if (!id.isEmpty() && !id.equals(event.path("event_id").asText())) {
                    var meta = match.path("metadata");
                    results.add(new Similar(id, meta.path("ticker").asText(), meta.path("score")
                            .asInt((int) Math.round(match.path("score").asDouble() * 100)), meta.path("generated_at").asText()));
                }
            }
        } catch (IOException | IllegalArgumentException unavailable) {
            return List.of();
        }
        return results.stream().limit(3).toList();
    }

    void remember(JsonNode event) throws InterruptedException {
        if (!enabled()) return;
        try {
            var values = Map.of("id", event.path("event_id").asText(), "values", embedding(event), "metadata",
                    Map.of("ticker", event.path("ticker").asText(), "kind", event.path("kind").asText(),
                            "score", event.path("score").asInt(), "generated_at", event.path("generated_at").asText()));
            http.post(endpoint + "/vectors/upsert", headers, Map.of("vectors", List.of(values), "namespace", "signals"), Duration.ofSeconds(10));
        } catch (IOException | IllegalArgumentException unavailable) {
            // A memory write must never undo publication.
        }
    }

    private static double[] embedding(JsonNode event) {
        StringBuilder text = new StringBuilder(event.path("kind").asText()).append(' ').append(event.path("ticker").asText())
                .append(' ').append(event.path("issuer_name").asText());
        event.path("reasons").forEach(reason -> text.append(' ').append(reason.asText()));
        event.path("members").forEach(member -> text.append(' ').append(member.path("role").asText()));
        var tokens = TOKEN.matcher(text.toString().toLowerCase(Locale.ROOT));
        var vector = new double[64];
        while (tokens.find()) {
            int hash = 0x811c9dc5;
            for (char value : tokens.group().toCharArray()) {
                hash = (hash ^ value) * 0x01000193;
            }
            vector[hash & 63]++;
        }
        double norm = Math.sqrt(Arrays.stream(vector).map(value -> value * value).sum());
        if (norm > 0) {
            for (int index = 0; index < vector.length; index++) {
                vector[index] = Math.round(vector[index] / norm * 1_000_000) / 1_000_000.0;
            }
        }
        return vector;
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }
}
