package org.outsiders.agent.storage;

import java.time.LocalDate;
import java.util.List;
import org.outsiders.agent.comparison.PurchaseHistory;
import org.outsiders.agent.rules.Purchase;
import org.springframework.stereotype.Component;

@Component
class PostgresPurchaseHistory implements PurchaseHistory {
    private final PurchaseRepository repository;

    PostgresPurchaseHistory(PurchaseRepository repository) {
        this.repository = repository;
    }

    @Override
    public List<Purchase> filedBetween(LocalDate from, LocalDate to) {
        return repository.findByFiledBetweenOrderByFiledAscAccessionAscTradeDateAscIdAsc(from.toString(), to.toString())
                .stream().map(PurchaseRow::toPurchase).toList();
    }

    @Override
    public List<Purchase> forIssuer(String issuerCik) {
        return repository.findByIssuerCikOrderByTradeDateAscAccessionAsc(issuerCik)
                .stream().map(PurchaseRow::toPurchase).toList();
    }

    @Override
    public List<Purchase> forIssuerBetween(String issuerCik, String tradeDateFrom, String tradeDateTo,
                                           String filedOnOrBefore) {
        var rows = filedOnOrBefore == null
                ? repository.findByIssuerCikAndTradeDateBetweenOrderByTradeDateAscAccessionAsc(
                        issuerCik, tradeDateFrom, tradeDateTo)
                : repository.findByIssuerCikAndTradeDateBetweenAndFiledLessThanEqualOrderByTradeDateAscAccessionAsc(
                        issuerCik, tradeDateFrom, tradeDateTo, filedOnOrBefore);
        return rows.stream().map(PurchaseRow::toPurchase).toList();
    }

    @Override
    public List<Purchase> forDetection(String issuerCik, String ownerCik, String ownerName,
                                       String windowFrom, String windowTo, String lookbackFrom,
                                       String filedOnOrBefore) {
        return repository.detectionHistory(issuerCik, ownerCik.strip(), ownerName.strip(),
                        windowFrom, windowTo, lookbackFrom, filedOnOrBefore)
                .stream().map(PurchaseRow::toPurchase).toList();
    }

    @Override
    public List<Purchase> recent(String query, int limit) {
        String pattern = "%" + query.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%";
        return repository.recent(pattern, limit).stream().map(PurchaseRow::toPurchase).toList();
    }
}
