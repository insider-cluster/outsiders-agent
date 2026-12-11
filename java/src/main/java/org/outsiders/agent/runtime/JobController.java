package org.outsiders.agent.runtime;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.context.annotation.Profile;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("agent")
class JobController {
    private static final Pattern BEARER = Pattern.compile("^Bearer\\s+(\\S+)\\s*$", Pattern.CASE_INSENSITIVE);
    private final AgentJobs jobs;
    private final AgentSettings settings;
    private final Feedback feedback;
    private final ObjectMapper json;

    JobController(AgentJobs jobs, AgentSettings settings, Feedback feedback, ObjectMapper json) {
        this.jobs = jobs;
        this.settings = settings;
        this.feedback = feedback;
        this.json = json;
    }

    @PostMapping({"/api/poll", "/internal/poll", "/api/eval", "/internal/eval"})
    ResponseEntity<?> trigger(HttpServletRequest request, @RequestBody(required = false) String body) {
        var failure = authorize(request, "poll_not_configured");
        if (failure != null) {
            return failure;
        }
        String uri = request.getRequestURI();
        String kind = uri.endsWith("/eval") ? "eval" : "poll";
        String session = "eval".equals(kind) ? request.getHeader("x-evaluation-session") : null;
        if (session != null && !LocalDate.now(ZoneId.of("America/New_York")).toString().equals(session)) {
            return error(400, "invalid_evaluation_session");
        }
        String reason = request.getHeader("x-trigger-reason");
        if (!"internal".equals(reason) && !"external".equals(reason)) {
            JsonNode input = read(body);
            reason = input != null && "internal".equals(input.path("reason").asText()) ? "internal" : "external";
        }
        var result = jobs.submit(kind, reason, session);
        String outcome = result.get("reason").toString();
        int status = "already_evaluated".equals(outcome) ? 200 : uri.startsWith("/internal/") || Boolean.TRUE.equals(result.get("accepted"))
                ? 202 : outcome.startsWith("already_running:") ? 409 : 503;
        return ResponseEntity.status(status).body(result);
    }

    @PostMapping("/api/feedback/apply")
    ResponseEntity<?> applyFeedback(HttpServletRequest request, @RequestBody(required = false) String body) {
        var failure = authorize(request, "feedback_not_configured");
        if (failure != null) {
            return failure;
        }
        JsonNode input = body == null || body.isBlank() ? json.createObjectNode() : read(body);
        if (input == null) {
            return error(400, "invalid_body");
        }
        JsonNode horizon = input.path("horizon");
        int value = horizon.isMissingNode() ? settings.integer("AGENT_FEEDBACK_HORIZON", 20) : horizon.asInt(-1);
        if (!input.isObject() || !horizon.isMissingNode() && !horizon.isNumber() || !Set.of(20, 40, 60).contains(value)
                || horizon.isNumber() && horizon.asDouble() != value) {
            return error(400, "invalid_horizon");
        }
        return ResponseEntity.ok(feedback.apply(value));
    }

    private ResponseEntity<?> authorize(HttpServletRequest request, String disabled) {
        String secret = settings.get("POLL_SECRET", "");
        if (secret.isEmpty()) {
            return error(503, disabled);
        }
        String header = request.getHeader("Authorization");
        var bearer = BEARER.matcher(header == null ? "" : header);
        return bearer.matches() && equalSecret(bearer.group(1), secret) ? null : error(401, "unauthorized");
    }

    static boolean equalSecret(String a, String b) {
        try {
            var sha = MessageDigest.getInstance("SHA-256");
            return MessageDigest.isEqual(sha.digest(a.getBytes(StandardCharsets.UTF_8)), sha.digest(b.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    static ResponseEntity<?> error(int status, String code) {
        return ResponseEntity.status(status).body(Map.of("error", code));
    }

    private JsonNode read(String body) {
        try {
            return body == null || body.isBlank() ? null : json.readTree(body);
        } catch (JacksonException invalid) {
            return null;
        }
    }
}
