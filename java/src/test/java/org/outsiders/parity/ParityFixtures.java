package org.outsiders.parity;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import org.outsiders.agent.comparison.ComparisonReturns;
import org.outsiders.agent.comparison.RulesetComparison;
import org.outsiders.agent.edgar.Form4Parser;
import org.outsiders.agent.edgar.SecClient;
import org.outsiders.agent.rules.Ruleset;
import org.outsiders.agent.schedule.ScheduledEvaluation;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.annotation.ComponentScan;
import tools.jackson.databind.ObjectMapper;

/** JSON fixtures for verify-parity.ts. Never starts the agent or its jobs. */
@EnableAutoConfiguration
@ComponentScan({"org.outsiders.agent.comparison", "org.outsiders.agent.market",
        "org.outsiders.agent.rules", "org.outsiders.agent.storage"})
public class ParityFixtures {
    public static void main(String[] args) throws Exception {
        Object result = switch (args[0]) {
            case "comparison" -> compare(args);
            case "filing" -> new Form4Parser().parse(Files.readString(Path.of(args[1])),
                    new Form4Parser.Filing(args[2], args[3], "US"), true);
            case "window" -> ScheduledEvaluation.window(Instant.parse(args[1]));
            case "capture" -> new SecClient(System.getenv("SEC_ARCHIVES_URL"), System.getenv("SEC_USER_AGENT"), 8, 6)
                    .captureDay(LocalDate.parse(args[1]), 10);
            default -> throw new IllegalArgumentException("Unknown fixture");
        };
        System.out.println(new ObjectMapper().writeValueAsString(result));
    }

    private static RulesetComparison.Comparison compare(String[] args) throws Exception {
        try (var context = new SpringApplicationBuilder(ParityFixtures.class).web(WebApplicationType.NONE)
                .run("--spring.liquibase.enabled=false")) {
            var result = context.getBean(RulesetComparison.class).compare(
                    LocalDate.parse(args[1]), LocalDate.parse(args[2]), List.of(Ruleset.MINIMUM_CLUSTER_SIZE, Ruleset.OFFICER_OR_BREADTH));
            return args.length == 3 ? result
                    : context.getBean(ComparisonReturns.class).evaluate(result, LocalDate.parse(args[3]));
        }
    }
}
