package org.outsiders.agent.api;

import org.outsiders.agent.runtime.AgentSettings;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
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

    private final PublicQueries queries;
    private final AgentSettings.Agent agent;

    PublicController(PublicQueries queries, AgentSettings settings) {
        this.queries = queries;
        this.agent = settings.agent();
    }

    @GetMapping("/signals")
    public Map<String, ?> signals(@RequestParam(defaultValue = "50") int limit,
                                  @RequestParam(defaultValue = "") String ticker,
                                  @RequestParam(defaultValue = "") String kind) {
        var signals = queries.signals(Math.clamp(limit, 1, 200), ticker.strip(), kind.strip());
        return Map.of("signals", signals, "count", signals.size(), "generated_at", AgentSettings.now());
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
    public Map<String, ?> evaluations(@RequestParam(defaultValue = "50") int limit) {
        var evaluations = queries.evaluations(Math.clamp(limit, 1, 200));
        return Map.of("evals", evaluations, "count", evaluations.size());
    }

    @GetMapping("/decisions")
    public ResponseEntity<?> decisions(@RequestParam(defaultValue = "50") int limit,
                                       @RequestParam(defaultValue = "") String action,
                                       @RequestParam(defaultValue = "") String stage) {
        String selectedStage = stage.strip();
        if (!selectedStage.isEmpty() && !STAGES.contains(selectedStage)) {
            return ResponseEntity.badRequest().body(Map.of("error", "invalid_stage"));
        }
        var decisions = queries.decisions(Math.clamp(limit, 1, 200), action.strip(), selectedStage);
        return ResponseEntity.ok(Map.of("decisions", decisions, "count", decisions.size(), "generated_at", AgentSettings.now()));
    }

    @GetMapping("/weights")
    public Map<String, ?> weights() {
        var weights = queries.weights();
        return Map.of("weights", weights, "count", weights.size(), "min_samples", agent.feedbackMinSamples(),
                "learning_rate", agent.learningRate(), "min", agent.weightMin(), "max", agent.weightMax(),
                "horizon", agent.feedbackHorizon(), "generated_at", AgentSettings.now());
    }
}
