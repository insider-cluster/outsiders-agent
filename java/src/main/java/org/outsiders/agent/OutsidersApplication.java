package org.outsiders.agent;

import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;
import java.nio.file.Files;
import java.nio.file.Path;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.outsiders.agent.comparison.ComparisonReturns;
import org.outsiders.agent.comparison.RulesetComparison;
import org.outsiders.agent.edgar.Form4Parser;
import org.outsiders.agent.edgar.SecClient;
import org.outsiders.agent.rules.Ruleset;
import org.outsiders.agent.schedule.ScheduledEvaluation;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.Environment;

@SpringBootApplication
public class OutsidersApplication {
    public static void main(String[] args) throws Exception {
        if (args.length > 0 && "serve-api".equals(args[0])) {
            new SpringApplicationBuilder(OutsidersApplication.class).web(WebApplicationType.SERVLET)
                    .run(Arrays.copyOfRange(args, 1, args.length));
            return;
        }
        if (args.length > 0 && "serve".equals(args[0])) {
            new SpringApplicationBuilder(OutsidersApplication.class).profiles("agent").web(WebApplicationType.SERVLET)
                    .initializers(context -> context.getEnvironment().getPropertySources()
                            .addBefore("systemEnvironment", new MapPropertySource("outsidersDatabaseUrl",
                                    compatibilityProperties(context.getEnvironment()))))
                    .run(Arrays.copyOfRange(args, 1, args.length));
            return;
        }
        if (args.length > 0 && "parse-form4".equals(args[0])) {
            parseForm4(args);
            return;
        }
        if (args.length > 0 && "capture-day".equals(args[0])) {
            captureDay(args);
            return;
        }
        if (args.length > 0 && "scheduled-eval".equals(args[0])) {
            if (args.length == 3 && "--window".equals(args[1])) {
                System.out.println(new ObjectMapper().writeValueAsString(ScheduledEvaluation.window(Instant.parse(args[2]))));
            } else if (args.length == 1) {
                ScheduledEvaluation.trigger();
            } else {
                throw new IllegalArgumentException("Usage: scheduled-eval [--window ISO_INSTANT]");
            }
            return;
        }
        if (args.length < 3 || !"compare-rulesets".equals(args[0])) {
            System.err.println("Usage: java -jar outsiders-agent.jar compare-rulesets FROM TO [RETURN_THROUGH] [RULESET_ID ...]");
            System.err.println("       java -jar outsiders-agent.jar parse-form4 FILE ACCESSION FILED [MARKET]");
            System.err.println("       java -jar outsiders-agent.jar serve-api [SPRING_OPTIONS]");
            System.err.println("       java -jar outsiders-agent.jar serve [SPRING_OPTIONS]");
            System.err.println("       java -jar outsiders-agent.jar capture-day DAY [LIMIT]");
            System.err.println("       java -jar outsiders-agent.jar scheduled-eval [--window ISO_INSTANT]");
            System.exit(2);
        }

        LocalDate from = parseDate(args[1]);
        LocalDate to = parseDate(args[2]);
        LocalDate returnThrough = args.length > 3 ? parseDate(args[3]) : null;
        List<Ruleset> rulesets = args.length <= 4 ? List.of(Ruleset.values())
                : Arrays.stream(args, 4, args.length).map(Ruleset::byId).distinct().toList();
        if (from.isAfter(to) || returnThrough != null && returnThrough.isBefore(to) || rulesets.size() < 2) {
            throw new IllegalArgumentException("Choose an ordered date range, a return date on or after TO, and at least two distinct rulesets");
        }

        try (var context = new SpringApplicationBuilder(OutsidersApplication.class).web(WebApplicationType.NONE).run()) {
            var result = context.getBean(RulesetComparison.class).compare(from, to, rulesets);
            if (returnThrough != null) {
                result = context.getBean(ComparisonReturns.class).evaluate(result, returnThrough);
            }
            var json = context.getBean(ObjectMapper.class);
            System.out.println(json.writerWithDefaultPrettyPrinter().writeValueAsString(result));
        }
    }

    private static Map<String, Object> compatibilityProperties(Environment env) {
        Map<String, Object> result = new HashMap<>();
        boolean mock = !List.of("false", "0", "no", "off").contains(
                env.getProperty("MOCK_MODE", "true").strip().toLowerCase(java.util.Locale.ROOT));
        result.put("outsiders.default-schema", mock ? "outsiders_mock" : "outsiders_agent");
        String database = env.getProperty("DATABASE_URL", "");
        if (!database.isBlank() && env.getProperty("spring.datasource.url", "").isBlank()) {
            var uri = URI.create(database);
            if (!List.of("postgres", "postgresql").contains(uri.getScheme()) || uri.getHost() == null) {
                throw new IllegalArgumentException("DATABASE_URL must be a PostgreSQL connection URL");
            }
            String authority = uri.getRawAuthority();
            authority = authority.substring(authority.lastIndexOf('@') + 1);
            String query = uri.getRawQuery();
            String options = query == null || query.isBlank() ? "sslmode=require" : query;
            if (!options.matches("(?s)(?:.*&)?sslmode=.*")) {
                options += "&sslmode=require";
            }
            result.put("spring.datasource.url", "jdbc:postgresql://" + authority + uri.getRawPath() + "?" + options);
            if (uri.getRawUserInfo() != null) {
                String[] credentials = uri.getRawUserInfo().split(":", 2);
                if (env.getProperty("spring.datasource.username", "").isBlank()) {
                    result.put("spring.datasource.username", decodeCredential(credentials[0]));
                }
                if (credentials.length > 1 && env.getProperty("spring.datasource.password", "").isBlank()) {
                    result.put("spring.datasource.password", decodeCredential(credentials[1]));
                }
            }
        }
        return result;
    }

    private static String decodeCredential(String credential) {
        return URLDecoder.decode(credential.replace("+", "%2B"), StandardCharsets.UTF_8);
    }

    private static void parseForm4(String[] args) throws Exception {
        if (args.length < 4 || args.length > 5) {
            throw new IllegalArgumentException("Usage: parse-form4 FILE ACCESSION FILED [MARKET]");
        }
        var filing = new Form4Parser.Filing(args[2], parseDate(args[3]).toString(), args.length == 5 ? args[4] : "US");
        var purchases = new Form4Parser().parse(Files.readString(Path.of(args[1])), filing, true);
        System.out.println(new ObjectMapper().writerWithDefaultPrettyPrinter().writeValueAsString(purchases));
    }

    private static void captureDay(String[] args) throws Exception {
        if (args.length < 2 || args.length > 3) {
            throw new IllegalArgumentException("Usage: capture-day DAY [LIMIT]");
        }
        var env = System.getenv();
        var sec = new SecClient(env.getOrDefault("SEC_ARCHIVES_URL", "https://www.sec.gov/Archives/"),
                env.get("SEC_USER_AGENT"), Integer.parseInt(env.getOrDefault("EDGAR_MAX_RPS", "8")),
                Integer.parseInt(env.getOrDefault("EDGAR_DOWNLOAD_CONCURRENCY", "6")));
        var capture = sec.captureDay(parseDate(args[1]), args.length == 3 ? Integer.parseInt(args[2]) : 200);
        var json = JsonMapper.builder().build();
        System.out.println(json.writerWithDefaultPrettyPrinter().writeValueAsString(capture));
    }

    private static LocalDate parseDate(String date) {
        if (!date.matches("\\d{4}-\\d{2}-\\d{2}")) {
            throw new IllegalArgumentException("Expected YYYY-MM-DD: " + date);
        }
        return LocalDate.parse(date);
    }
}
