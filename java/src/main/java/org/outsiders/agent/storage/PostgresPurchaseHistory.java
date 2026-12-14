package org.outsiders.agent.storage;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDate;
import java.util.List;
import org.outsiders.agent.comparison.PurchaseHistory;
import org.outsiders.agent.rules.Purchase;
import org.springframework.stereotype.Component;
import org.springframework.jdbc.core.simple.JdbcClient;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.ObjectMapper;

@Component
class PostgresPurchaseHistory implements PurchaseHistory {
    private static final String COLUMNS = """
            accession, filed, issuer_cik, issuer_name, ticker, owner_cik, owner_name, role,
            officer_title, is_director, is_officer, is_ten_percent, trade_date, code, shares,
            price, acquired_disposed, shares_after, ownership_json, plan_10b5_1, market, value,
            stake_change_pct
            """;

    private final JdbcClient sql;
    private final ObjectMapper json;

    PostgresPurchaseHistory(JdbcClient sql, ObjectMapper json) {
        this.sql = sql;
        this.json = json;
    }

    private Purchase.Ownership ownership(ResultSet rs) throws SQLException {
        String text = rs.getString("ownership_json");
        if (text == null) return null;
        try {
            return json.readValue(text, Purchase.Ownership.class);
        } catch (JacksonException e) {
            throw new IllegalStateException("Invalid ownership_json", e);
        }
    }

    private Purchase map(ResultSet rs, int rowNum) throws SQLException {
        Double stake = rs.getObject("stake_change_pct", Double.class);
        return new Purchase(
                rs.getString("accession"), rs.getString("filed"), rs.getString("issuer_cik"),
                rs.getString("issuer_name"), rs.getString("ticker"), rs.getString("owner_cik"),
                rs.getString("owner_name"), rs.getString("role"), rs.getString("officer_title"),
                rs.getInt("is_director") == 1, rs.getInt("is_officer") == 1, rs.getInt("is_ten_percent") == 1,
                rs.getString("trade_date"), rs.getString("code"), rs.getDouble("shares"), rs.getDouble("price"),
                rs.getString("acquired_disposed"), rs.getDouble("shares_after"), ownership(rs),
                rs.getInt("plan_10b5_1") == 1, rs.getString("market"), rs.getDouble("value"), stake);
    }

    @Override
    public List<Purchase> filedBetween(LocalDate from, LocalDate to) {
        return sql.sql("SELECT " + COLUMNS + " FROM purchases WHERE filed BETWEEN :from AND :to "
                        + "ORDER BY filed ASC, accession ASC, trade_date ASC, id ASC")
                .param("from", from.toString()).param("to", to.toString())
                .query(this::map).list();
    }

    @Override
    public List<Purchase> forIssuer(String issuerCik) {
        return sql.sql("SELECT " + COLUMNS + " FROM purchases WHERE issuer_cik = :cik "
                        + "ORDER BY trade_date ASC, accession ASC")
                .param("cik", issuerCik).query(this::map).list();
    }

    @Override
    public List<Purchase> forIssuerBetween(String issuerCik, String tradeDateFrom, String tradeDateTo,
                                           String filedOnOrBefore) {
        var stmt = sql.sql("SELECT " + COLUMNS + " FROM purchases WHERE issuer_cik = :cik "
                        + "AND trade_date BETWEEN :from AND :to "
                        + (filedOnOrBefore == null ? "" : "AND filed <= :filedBound ")
                        + "ORDER BY trade_date ASC, accession ASC")
                .param("cik", issuerCik).param("from", tradeDateFrom).param("to", tradeDateTo);
        if (filedOnOrBefore != null) stmt = stmt.param("filedBound", filedOnOrBefore);
        return stmt.query(this::map).list();
    }

    @Override
    public List<Purchase> forDetection(String issuerCik, String ownerCik, String ownerName,
                                       String windowFrom, String windowTo, String lookbackFrom,
                                       String filedOnOrBefore) {
        return sql.sql("SELECT " + COLUMNS + """
                         FROM purchases
                         WHERE issuer_cik = :cik
                           AND (CAST(:filedBound AS TEXT) IS NULL OR filed <= CAST(:filedBound AS TEXT))
                           AND ((trade_date BETWEEN :windowFrom AND :windowTo)
                                OR (((btrim(owner_cik) <> '' AND btrim(owner_cik) = :ownerCik)
                                     OR (btrim(owner_cik) = '' AND lower(btrim(owner_name)) = lower(:ownerName)))
                                    AND trade_date BETWEEN :lookbackFrom AND :windowTo))
                         ORDER BY trade_date ASC, accession ASC
                        """)
                .param("cik", issuerCik).param("ownerCik", ownerCik.strip()).param("ownerName", ownerName.strip())
                .param("windowFrom", windowFrom).param("windowTo", windowTo)
                .param("lookbackFrom", lookbackFrom).param("filedBound", filedOnOrBefore)
                .query(this::map).list();
    }

    // Must match the expression indexed in 003-admin-search.sql.
    private static final String SEARCH_TEXT =
            "(ticker || ' ' || issuer_name || ' ' || owner_name || ' ' || role || ' ' || officer_title || ' ' || accession)";

    @Override
    public List<Purchase> recent(String query, int limit) {
        if (query == null || query.isBlank()) {
            return sql.sql("SELECT " + COLUMNS + """
                             FROM purchases ORDER BY trade_date DESC, filed DESC, created_at DESC LIMIT :limit
                             """)
                    .param("limit", limit).query(this::map).list();
        }
        String pattern = "%" + query.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%";
        // The concat clause lets pg_trgm answer the search; the OR clauses keep
        // the exact per-column semantics for terms the index cannot serve.
        return sql.sql("SELECT " + COLUMNS + " FROM purchases WHERE " + SEARCH_TEXT + """
                         ILIKE :query ESCAPE '!' AND (ticker ILIKE :query ESCAPE '!'
                         OR issuer_name ILIKE :query ESCAPE '!' OR owner_name ILIKE :query ESCAPE '!'
                         OR role ILIKE :query ESCAPE '!' OR officer_title ILIKE :query ESCAPE '!'
                         OR accession ILIKE :query ESCAPE '!')
                         ORDER BY trade_date DESC, filed DESC, created_at DESC LIMIT :limit
                         """)
                .param("query", pattern).param("limit", limit).query(this::map).list();
    }
}
