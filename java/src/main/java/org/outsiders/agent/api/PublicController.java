package org.outsiders.agent.api;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api")
class PublicController {
    private static final Pattern SIGNAL_ID = Pattern.compile("[a-f0-9]{32}");
    private static final Set<String> STAGES = Set.of("triage", "news", "final");
    private static final DateTimeFormatter TIMESTAMP = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    private final PublicQueries queries;
    private final int minSamples;
    private final double learningRate;
    private final double weightMin;
    private final double weightMax;
    private final int feedbackHorizon;

    PublicController(PublicQueries queries,
                     @Value("${AGENT_FEEDBACK_MIN_SAMPLES:#{null}}") Integer minSamples,
                     @Value("${MOCK_MODE:false}") boolean mockMode,
                     @Value("${AGENT_LEARNING_RATE:0.05}") double learningRate,
                     @Value("${AGENT_WEIGHT_MIN:0.5}") double weightMin,
                     @Value("${AGENT_WEIGHT_MAX:2}") double weightMax,
                     @Value("${AGENT_FEEDBACK_HORIZON:20}") int feedbackHorizon) {
        this.queries = queries;
        this.minSamples = minSamples == null ? (mockMode ? 1 : 5) : minSamples;
        this.learningRate = learningRate;
        this.weightMin = weightMin;
        this.weightMax = weightMax;
        this.feedbackHorizon = feedbackHorizon;
    }

    @GetMapping("/signals")
    public Map<String, ?> signals(@RequestParam(required = false) String limit,
                                  @RequestParam(defaultValue = "") String ticker,
                                  @RequestParam(defaultValue = "") String kind) {
        var signals = queries.signals(limit(limit), ticker.strip(), kind.strip());
        return Map.of("signals", signals, "count", signals.size(), "generated_at", timestamp());
    }

    @GetMapping("/signals/{id}")
    public ResponseEntity<?> signal(@PathVariable String id) {
        if (!SIGNAL_ID.matcher(id).matches()) {
            return ResponseEntity.badRequest().body(Map.of("error", "invalid_signal_id"));
        }
        var signal = queries.signal(id);
        if (signal.isEmpty()) {
            return ResponseEntity.status(404).body(Map.of("error", "signal_not_found"));
        }
        return ResponseEntity.ok(Map.of("signal", signal.get(), "evals", queries.evaluationsForSignal(id)));
    }

    @GetMapping("/evaluations")
    public Map<String, ?> evaluations(@RequestParam(required = false) String limit) {
        var evaluations = queries.evaluations(limit(limit));
        return Map.of("evals", evaluations, "count", evaluations.size());
    }

    @GetMapping("/decisions")
    public ResponseEntity<?> decisions(@RequestParam(required = false) String limit,
                                       @RequestParam(defaultValue = "") String action,
                                       @RequestParam(defaultValue = "") String stage) {
        String selectedStage = stage.strip();
        if (!selectedStage.isEmpty() && !STAGES.contains(selectedStage)) {
            return ResponseEntity.badRequest().body(Map.of("error", "invalid_stage"));
        }
        var decisions = queries.decisions(limit(limit), action.strip(), selectedStage);
        return ResponseEntity.ok(Map.of("decisions", decisions, "count", decisions.size(), "generated_at", timestamp()));
    }

    @GetMapping("/weights")
    public Map<String, ?> weights() {
        var weights = queries.weights();
        return Map.of("weights", weights, "count", weights.size(), "min_samples", minSamples, "learning_rate", learningRate,
                "min", weightMin, "max", weightMax, "horizon", feedbackHorizon, "generated_at", timestamp());
    }

    private static int limit(String value) {
        if (value == null) {
            return 50;
        }
        String raw = value.strip();
        if (raw.isEmpty()) {
            return 1;
        }
        try {
            double number = Double.parseDouble(raw);
            return Double.isFinite(number) ? Math.max(1, Math.min(200, (int) number)) : 50;
        } catch (NumberFormatException invalid) {
            return 50;
        }
    }

    private static String timestamp() {
        return TIMESTAMP.format(Instant.now());
    }
}
