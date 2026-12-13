package org.outsiders.agent.runtime;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.outsiders.agent.rules.Ruleset;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/admin/rules")
class RulesController {
    record Activation(@NotBlank @JsonProperty("ruleset_id") String id) {}
    record Request(@NotNull LocalDate from, @NotNull LocalDate to,
                   @JsonProperty("return_through") LocalDate through,
                   @NotNull @Size(min = 2) List<@NotBlank String> rulesets) {}

    private final AgentWorkflow workflow;
    private final AgentStore store;
    private final AgentSettings settings;
    private final ComparisonService comparisons;

    RulesController(AgentWorkflow workflow, AgentStore store, AgentSettings settings, ComparisonService comparisons) {
        this.workflow = workflow;
        this.store = store;
        this.settings = settings;
        this.comparisons = comparisons;
    }

    @GetMapping
    Map<String, ?> rules() {
        Ruleset active = workflow.ruleset();
        return Map.of("active", active.id(), "settings", active.thresholds(),
                "comparison_max_days", settings.admin().maxDays(),
                "rulesets", Arrays.stream(Ruleset.values()).map(RulesController::describe).toList());
    }

    private static Map<String, ?> describe(Ruleset rule) {
        if (rule.singleOnly()) {
            String condition = switch (rule) {
                case EXECUTIVE_PURCHASES -> "Reported CEO/CFO buying directly held common or ordinary shares.";
                case CEO_CFO_LARGE_BUY -> "Reported CEO/CFO increasing a positive prior shareholding by at least 5%.";
                case SKIN_IN_THE_GAME -> "Reported stake increase of at least 25%.";
                case FILING_SPEED -> "Any insider.";
                default -> throw new IllegalStateException(rule.id());
            };
            String extra = switch (rule) {
                case EXECUTIVE_PURCHASES -> " && chief && directCommon";
                case CEO_CFO_LARGE_BUY -> " && chief && priorShares > 0 && shares / priorShares >= 0.05";
                case SKIN_IN_THE_GAME -> " && stakeChangePct >= 25";
                default -> "";
            };
            String single = String.format(java.util.Locale.US,
                    "%s At least $%,d, no 10b5-1 plan, filed within %d calendar days.",
                    condition, rule.thresholds().bigTrade(), rule.maxLag());
            return Map.of("id", rule.id(), "label", rule.label(),
                    "description", Map.of("cluster", "Disabled.", "single", single),
                    "code", Map.of("cluster", "false", "single", "purchase && acquired && !plan10b5_1 && value >= "
                            + rule.thresholds().bigTrade() + " && lag >= 0 && lag <= " + rule.maxLag() + extra));
        }
        boolean breadth = rule == Ruleset.OFFICER_OR_BREADTH;
        return Map.of("id", rule.id(), "label", rule.label(),
                "description", Map.of("cluster", "At least 3 buyers, each with a purchase of $10,000 or more in 5 days, "
                        + "and a cluster total of $500,000 or more." + (breadth ? " Also requires an officer or 4 buyers, "
                        + "$1 million total and at least 2 distinct trade dates." : ""),
                        "single", breadth ? "At least $1 million with a stake increase of at least 25%."
                                : "At least $1 million and a top leader, first purchase in 12 months, or a 25% stake increase."),
                "code", Map.of("cluster", "buyers >= 3 && total >= 500_000" + (breadth
                        ? "\n    && (isOfficer || (buyers >= 4 && total >= 1_000_000 && tradeDates >= 2))" : ""),
                        "single", "value >= 1_000_000 && " + (breadth ? "stakeJump" : "(topRole || firstPurchase || stakeJump)")));
    }

    @PutMapping("/active")
    ResponseEntity<?> activate(@RequestHeader(value = "x-outsiders-action", defaultValue = "") String action,
                               @Valid @RequestBody Activation input) {
        if (!"activate-ruleset".equals(action)) return ApiErrors.error(400, "invalid_action");
        try {
            var ruleset = Ruleset.byId(input.id());
            store.writeState(AgentWorkflow.ACTIVE_RULESET, ruleset.id());
            return ResponseEntity.ok(Map.of("active", ruleset.id()));
        } catch (IllegalArgumentException invalid) {
            return ApiErrors.error(400, "invalid_ruleset");
        }
    }

    @PostMapping("/comparison")
    ResponseEntity<?> compare(@RequestHeader(value = "x-outsiders-action", defaultValue = "") String action,
                              @Valid @RequestBody Request input) throws InterruptedException {
        if (!"compare-rulesets".equals(action)) return ApiErrors.error(400, "invalid_action");
        List<Ruleset> ids;
        try {
            ids = input.rulesets().stream().map(Ruleset::byId).distinct().toList();
        } catch (IllegalArgumentException invalid) {
            ids = List.of();
        }
        if (ids.size() != input.rulesets().size()) {
            return ApiErrors.detail(400, "invalid_rulesets", "Choose distinct registered rulesets.");
        }
        LocalDate today = LocalDate.now(ZoneOffset.UTC);
        if (input.from().isAfter(input.to()) || input.to().isAfter(today)
                || input.through() != null && (input.through().isBefore(input.to()) || input.through().isAfter(today))) {
            return ApiErrors.detail(400, "invalid_dates", "Use past or current filing dates and a return cutoff on or after TO.");
        }
        int max = settings.admin().maxDays();
        if (ChronoUnit.DAYS.between(input.from(), input.to()) + 1 > max) {
            return ApiErrors.detail(400, "range_too_long", "Choose a filing range of " + max + " days or fewer.");
        }
        return comparisons.compare(input.from(), input.to(), input.through(), ids)
                .<ResponseEntity<?>>map(ResponseEntity::ok)
                .orElseGet(() -> ApiErrors.detail(409, "comparison_busy", "A ruleset comparison is already running."));
    }
}
