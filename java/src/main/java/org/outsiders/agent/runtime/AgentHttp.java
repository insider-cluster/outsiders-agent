package org.outsiders.agent.runtime;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("agent")
class AgentHttp {
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final ObjectMapper json;

    AgentHttp(ObjectMapper json) {
        this.json = json;
    }

    JsonNode post(String endpoint, Map<String, String> headers, Object body, Duration timeout)
            throws IOException, InterruptedException {
        String encoded;
        try {
            encoded = json.writeValueAsString(body);
        } catch (JacksonException invalid) {
            throw new IOException("Could not encode provider request", invalid);
        }
        var request = HttpRequest.newBuilder(URI.create(endpoint)).header("Content-Type", "application/json")
                .timeout(timeout).POST(HttpRequest.BodyPublishers.ofString(encoded));
        headers.forEach(request::header);
        var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            throw new IOException("Provider returned HTTP " + response.statusCode());
        }
        try {
            return json.readTree(response.body());
        } catch (JacksonException invalid) {
            throw new IOException("Provider returned invalid JSON", invalid);
        }
    }
}
