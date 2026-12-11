package org.outsiders.agent.storage;

import java.util.List;
import org.springframework.data.repository.Repository;
import org.springframework.data.repository.query.Param;

interface PurchaseRepository extends Repository<PurchaseRow, String> {
    List<PurchaseRow> findByFiledBetweenOrderByFiledAscAccessionAscTradeDateAscIdAsc(String from, String to);

    List<PurchaseRow> findByIssuerCikOrderByTradeDateAscAccessionAsc(String issuerCik);

    List<PurchaseRow> findByIssuerCikAndTradeDateBetweenOrderByTradeDateAscAccessionAsc(
            String issuerCik, String from, String to);

    List<PurchaseRow> findByIssuerCikAndTradeDateBetweenAndFiledLessThanEqualOrderByTradeDateAscAccessionAsc(
            String issuerCik, String from, String to, String filedOnOrBefore);

    @org.springframework.data.jpa.repository.Query(value = """
            SELECT * FROM purchases
             WHERE issuer_cik = :cik
               AND (:filedBound IS NULL OR filed <= :filedBound)
               AND ((trade_date BETWEEN :windowFrom AND :windowTo)
                    OR (((btrim(owner_cik) <> '' AND btrim(owner_cik) = :ownerCik)
                         OR (btrim(owner_cik) = '' AND lower(btrim(owner_name)) = lower(:ownerName)))
                        AND trade_date BETWEEN :lookbackFrom AND :windowTo))
             ORDER BY trade_date ASC, accession ASC
            """, nativeQuery = true)
    List<PurchaseRow> detectionHistory(@Param("cik") String issuerCik,
                                       @Param("ownerCik") String ownerCik,
                                       @Param("ownerName") String ownerName,
                                       @Param("windowFrom") String windowFrom,
                                       @Param("windowTo") String windowTo,
                                       @Param("lookbackFrom") String lookbackFrom,
                                       @Param("filedBound") String filedOnOrBefore);

    @org.springframework.data.jpa.repository.Query(value = """
            SELECT * FROM purchases WHERE (:query = '%%' OR ticker ILIKE :query ESCAPE '!'
              OR issuer_name ILIKE :query ESCAPE '!' OR owner_name ILIKE :query ESCAPE '!'
              OR role ILIKE :query ESCAPE '!' OR officer_title ILIKE :query ESCAPE '!' OR accession ILIKE :query ESCAPE '!')
              ORDER BY trade_date DESC, filed DESC, created_at DESC LIMIT :limit
            """, nativeQuery = true)
    List<PurchaseRow> recent(String query, int limit);
}
