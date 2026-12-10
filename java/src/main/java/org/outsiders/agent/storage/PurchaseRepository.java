package org.outsiders.agent.storage;

import java.util.List;
import org.springframework.data.repository.Repository;

interface PurchaseRepository extends Repository<PurchaseRow, String> {
    List<PurchaseRow> findByFiledBetweenOrderByFiledAscAccessionAscTradeDateAscIdAsc(String from, String to);

    List<PurchaseRow> findByIssuerCikOrderByTradeDateAscAccessionAsc(String issuerCik);

    @org.springframework.data.jpa.repository.Query(value = """
            SELECT * FROM purchases WHERE (:query = '%%' OR ticker ILIKE :query ESCAPE '!'
              OR issuer_name ILIKE :query ESCAPE '!' OR owner_name ILIKE :query ESCAPE '!'
              OR role ILIKE :query ESCAPE '!' OR officer_title ILIKE :query ESCAPE '!' OR accession ILIKE :query ESCAPE '!')
              ORDER BY trade_date DESC, filed DESC, created_at DESC LIMIT :limit
            """, nativeQuery = true)
    List<PurchaseRow> recent(String query, int limit);
}
