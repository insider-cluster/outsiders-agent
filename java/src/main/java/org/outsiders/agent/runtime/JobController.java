package org.outsiders.agent.runtime;

import java.time.LocalDate;
import java.time.ZoneId;
import java.util.Set;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
class JobController {
    record Trigger(String reason) {}
    record FeedbackRequest(Integer horizon) {}

    private final AgentJobs jobs;
    private final AgentSettings settings;
    private final Feedback feedback;

    JobController(AgentJobs jobs, AgentSettings settings, Feedback feedback) {
        this.jobs = jobs;
        this.settings = settings;
        this.feedback = feedback;
    }

    @PostMapping("/api/poll")
    ResponseEntity<?> poll(@RequestHeader(value = "X-Trigger-Reason", required = false) String header,
                           @RequestBody(required = false) Trigger trigger) {
        return submit("poll", header, trigger, null);
    }

    @PostMapping("/api/eval")
    ResponseEntity<?> evaluate(@RequestHeader(value = "X-Trigger-Reason", required = false) String header,
                               @RequestHeader(value = "X-Evaluation-Session", required = false) LocalDate session,
                               @RequestBody(required = false) Trigger trigger) {
        if (session != null && !LocalDate.now(ZoneId.of("America/New_York")).equals(session)) {
            return ApiErrors.error(400, "invalid_evaluation_session");
        }
        return submit("eval", header, trigger, session);
    }

    private ResponseEntity<?> submit(String kind, String header, Trigger trigger, LocalDate session) {
        String reason = header != null || trigger == null ? header : trigger.reason();
        var result = jobs.submit(kind, "internal".equals(reason) ? "internal" : "external",
                session == null ? null : session.toString());
        if (result.accepted()) return ResponseEntity.accepted().body(result);
        if (result.reason().equals("already_evaluated")) return ResponseEntity.ok(result);
        return ResponseEntity.status(result.reason().startsWith("already_running:") ? 409 : 503).body(result);
    }

    @PostMapping("/api/feedback/apply")
    ResponseEntity<?> applyFeedback(@RequestBody(required = false) FeedbackRequest request) {
        int horizon = request == null || request.horizon() == null ? settings.agent().feedbackHorizon() : request.horizon();
        if (!Set.of(20, 40, 60).contains(horizon)) return ApiErrors.error(400, "invalid_horizon");
        return ResponseEntity.ok(feedback.apply(horizon));
    }
}
