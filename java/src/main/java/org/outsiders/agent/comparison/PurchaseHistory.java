package org.outsiders.agent.comparison;

import java.time.LocalDate;
import java.util.List;
import org.outsiders.agent.rules.Purchase;

public interface PurchaseHistory {
    List<Purchase> filedBetween(LocalDate from, LocalDate to);

    List<Purchase> forIssuer(String issuerCik);

    /**
     * Issuer purchases with tradeDate in [tradeDateFrom, tradeDateTo] (ISO dates,
     * inclusive) and, when filedOnOrBefore is non-null, filed on or before it.
     * Detection only needs the cluster window plus a 366-day lookback, so callers
     * should prefer this over the unbounded forIssuer read.
     */
    default List<Purchase> forIssuerBetween(String issuerCik, String tradeDateFrom, String tradeDateTo,
                                            String filedOnOrBefore) {
        return forIssuer(issuerCik);
    }

    /**
     * The only issuer rows detection can inspect for one purchase: tradeDate in
     * the cluster window [windowFrom, windowTo], or same-owner rows with
     * tradeDate in [lookbackFrom, windowTo]; filedOnOrBefore bounds filed when
     * non-null. Implementations may return a superset; callers re-apply the
     * exact predicate in memory.
     */
    default List<Purchase> forDetection(String issuerCik, String ownerCik, String ownerName,
                                        String windowFrom, String windowTo, String lookbackFrom,
                                        String filedOnOrBefore) {
        return forIssuer(issuerCik);
    }

    List<Purchase> recent(String query, int limit);
}
