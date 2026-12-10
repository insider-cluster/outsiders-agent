package org.outsiders.agent.comparison;

import java.time.LocalDate;
import java.util.List;
import org.outsiders.agent.rules.Purchase;

public interface PurchaseHistory {
    List<Purchase> filedBetween(LocalDate from, LocalDate to);

    List<Purchase> forIssuer(String issuerCik);

    List<Purchase> recent(String query, int limit);
}
