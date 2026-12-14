package org.outsiders.agent.storage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import javax.sql.DataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.outsiders.agent.comparison.PurchaseHistory;
import org.outsiders.agent.runtime.AdminSearchTestSupport;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import tools.jackson.databind.ObjectMapper;

class PostgresPurchaseHistoryTest {
    private AdminSearchTestSupport.Database database;
    private String schema;
    private DataSource dataSource;
    private PurchaseHistory history;

    @BeforeEach
    void setUp() throws Exception {
        database = AdminSearchTestSupport.connectOrSkip();
        schema = AdminSearchTestSupport.freshSchema(database);
        dataSource = database.dataSource(schema);
        history = new PostgresPurchaseHistory(JdbcClient.create(new JdbcTemplate(dataSource)), new ObjectMapper());
        seed();
    }

    @AfterEach
    void tearDown() {
        if (dataSource instanceof AutoCloseable closeable) {
            try { closeable.close(); } catch (Exception ignored) {}
        }
        if (database != null && schema != null) AdminSearchTestSupport.drop(database, schema);
    }

    @Test
    void recentSearchesAcrossColumnsCaseInsensitively() {
        assertEquals(1, history.recent("acme", 10).size());
        assertEquals("ACME", history.recent("ALICE", 10).get(0).ticker());
        assertEquals("BETA", history.recent("director", 10).get(0).ticker());
        assertTrue(history.recent("100%", 10).isEmpty());
    }

    @Test
    void recentWithoutSearchReturnsLatestTradesFirst() {
        var rows = history.recent("", 10);
        assertEquals(2, rows.size());
        assertEquals("ACME", rows.get(0).ticker());
        assertEquals("BETA", rows.get(1).ticker());
    }

    private void seed() throws Exception {
        try (var connection = database.connection();
             var statement = connection.createStatement()) {
            statement.execute("SET search_path TO " + schema);
            insert(statement, "search-1", "ACME", "Acme Corporation", "Alice Smith",
                    "Chief Executive Officer", "2026-11-20");
            insert(statement, "search-2", "BETA", "Beta Industries", "Bob Jones",
                    "Director", "2026-11-19");
        }
    }

    private static void insert(java.sql.Statement statement, String accession, String ticker, String issuer,
                               String owner, String role, String tradeDate) throws Exception {
        statement.execute("INSERT INTO purchases(id,accession,filed,issuer_cik,issuer_name,ticker,owner_cik,"
                + "owner_name,role,officer_title,is_director,is_officer,is_ten_percent,trade_date,code,shares,price,"
                + "acquired_disposed,shares_after,ownership_json,plan_10b5_1,market,value,stake_change_pct,created_at) VALUES ("
                + sql(accession) + "," + sql(accession) + ",'2026-11-20','0001'," + sql(issuer) + "," + sql(ticker)
                + ",'0002'," + sql(owner) + "," + sql(role) + ",'',1,0,0," + sql(tradeDate)
                + ",'P',100,10,'A',1000,NULL,0,'US',1000,NULL,'2026-11-20T12:00:00.000Z')");
    }

    private static String sql(String value) {
        return "'" + value.replace("'", "''") + "'";
    }
}
