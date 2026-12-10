package org.outsiders.agent.rules;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import tools.jackson.databind.PropertyNamingStrategies;
import tools.jackson.databind.annotation.JsonNaming;
import java.util.List;

@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)
@JsonInclude(JsonInclude.Include.NON_NULL)
@JsonIgnoreProperties(ignoreUnknown = true)
public record Signal(
        String eventId, AppliedRuleset ruleset, String generatedAt, String kind, String source, String market,
        String currency, String ticker, String issuerCik, String issuerName, int windowDays, int insiderCount,
        double totalValue, int minInsiders, int minTotal, String triggerOwnerName, double triggerValue,
        List<Member> members, List<String> reasons, List<String> reasonCodes, int score, String priority,
        String title, String summary, String accession, String filingDate, String secUrl, String tradeDate
) {
    public record AppliedRuleset(String id, Ruleset.Thresholds settings) {}

    public record Member(String ownerCik, String ownerName, String role, double value, String lastDate, String accession) {}
}
