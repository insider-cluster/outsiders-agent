package org.outsiders.agent.rules;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.Locale;

public record Purchase(
        String accession, String filed, String issuerCik, String issuerName, String ticker,
        String ownerCik, String ownerName, String role, String officerTitle,
        boolean isDirector, boolean isOfficer, boolean isTenPercent,
        String tradeDate, String code, double shares, double price, String acquiredDisposed,
        double sharesAfter, @JsonInclude(JsonInclude.Include.NON_NULL) Ownership ownership,
        @JsonProperty("plan10b5_1") boolean plan10b51, String market, double value, Double stakeChangePct
) {
    public record Ownership(String type, String nature, String security) {}

    public String ownerKey() {
        return ownerCik.isBlank() ? "name:" + ownerName.strip().toLowerCase(Locale.ROOT) : ownerCik.strip();
    }

    public String issuerKey() {
        return issuerCik.isBlank() ? "name:" + issuerName.strip().toLowerCase(Locale.ROOT) : "cik:" + issuerCik.strip();
    }

    public String singleStateKey() {
        return "single:" + issuerKey() + ":" + ownerKey();
    }

    Purchase withOwnership(Ownership updated) {
        return new Purchase(accession, filed, issuerCik, issuerName, ticker, ownerCik, ownerName, role, officerTitle,
                isDirector, isOfficer, isTenPercent, tradeDate, code, shares, price, acquiredDisposed, sharesAfter,
                updated, plan10b51, market, value, stakeChangePct);
    }
}
