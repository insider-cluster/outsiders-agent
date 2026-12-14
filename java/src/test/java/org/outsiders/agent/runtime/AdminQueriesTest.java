package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import tools.jackson.databind.ObjectMapper;

class AdminQueriesTest {
    private AdminSearchTestSupport.Database database;
    private String schema;
    private DataSource dataSource;
    private AdminQueries queries;

    @BeforeEach
    void setUp() throws Exception {
        database = AdminSearchTestSupport.connectOrSkip();
        schema = AdminSearchTestSupport.freshSchema(database);
        dataSource = database.dataSource(schema);
        var jdbc = JdbcClient.create(new JdbcTemplate(dataSource));
        var store = new AgentStore(new JdbcTemplate(dataSource), jdbc, new ObjectMapper());
        queries = new AdminQueries(store, jdbc);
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
    void messagesSearchMatchesBeforeLimiting() {
        assertEquals(List.of("newer"), ids(queries.messages("", 1)));
        assertEquals(List.of("older"), ids(queries.messages("ORCH HOLDINGS", 10)));
        assertEquals(List.of("older"), ids(queries.messages("HOLDINGS 100%", 10)));
        assertTrue(queries.messages("_%", 10).isEmpty());
    }

    @Test
    void candidatesSearchMatchesTextAndStatusBeforeLimiting() {
        assertEquals(List.of("newer"), ids(queries.candidates("pending", "", 1)));
        assertEquals(List.of("older"), ids(queries.candidates("pending", "ORCH EXPOSURE", 10)));
        assertTrue(queries.candidates("rejected", "exposure", 10).isEmpty());
        assertEquals(List.of("older"), ids(queries.candidates("", "orch", 10)));
    }

    @Test
    void deliveriesAreGroupedInOneLookup() {
        var grouped = queries.deliveriesByEvent(List.of("older", "newer"));
        assertEquals(1, grouped.get("older").size());
        assertEquals("42", grouped.get("older").get(0).get("message_id"));
        assertEquals(9, grouped.get("newer").size());
        assertEquals(grouped.get("older"), queries.deliveries("older"));
        assertTrue(queries.deliveriesByEvent(List.of()).isEmpty());
        assertTrue(queries.deliveries("missing").isEmpty());
    }

    private static List<String> ids(List<?> rows) {
        return rows.stream().map(row -> ((tools.jackson.databind.JsonNode) row).path("event_id").asText()).toList();
    }

    private void seed() throws Exception {
        String olderPayload = """
                {"event_id":"older","kind":"cluster_usa","ticker":"ORCH","issuer_name":"Orchards Inc",
                 "title":"$ORCH cluster","summary":"Insiders bought orchards.","priority":"HIGH",
                 "accession":"acc-older","sec_url":"https://www.sec.gov/older",
                 "reasons":["Cluster detected","Unusual orchard exposure"],
                 "members":[{"ownerName":"Alice Smith"}],
                 "news":[],"similar":[],"explanation":"A 100% increase in holdings."}
                """.replace("\n", " ");
        String newerPayload = """
                {"event_id":"newer","kind":"single_usa","ticker":"ACME","issuer_name":"Acme Corp",
                 "title":"$ACME single","summary":"An insider bought Acme.","priority":"HIGH",
                 "accession":"acc-newer","sec_url":"https://www.sec.gov/newer",
                 "reasons":["single purchase"],"members":[{"ownerName":"Bob Jones"}],
                 "news":[],"similar":[],"explanation":"A routine purchase."}
                """.replace("\n", " ");
        try (var connection = database.connection();
             var statement = connection.createStatement()) {
            statement.execute("SET search_path TO " + schema);
            insertSignal(statement, "older", "ORCH", "Orchards Inc", "2026-11-21T12:00:00.000Z", olderPayload);
            insertSignal(statement, "newer", "ACME", "Acme Corp", "2026-11-22T12:00:00.000Z", newerPayload);
            insertDelivery(statement, "older", 0, "42");
            for (int chunk = 0; chunk < 9; chunk++) insertDelivery(statement, "newer", chunk, null);
        }
        var jdbc = JdbcClient.create(new JdbcTemplate(dataSource));
        insertCandidate(jdbc, "older", olderPayload, "pending", "2026-11-20");
        insertCandidate(jdbc, "newer", newerPayload, "pending", "2026-11-22");
    }

    private static void insertSignal(java.sql.Statement statement, String id, String ticker, String issuer,
                                     String generatedAt, String payload) throws Exception {
        statement.execute("INSERT INTO signals(event_id,kind,ticker,issuer_cik,issuer_name,window_days,"
                + "insider_count,total_value,score,priority,title,summary,generated_at,payload,status,created_at) VALUES ("
                + sql(id) + ",'single_usa'," + sql(ticker) + ",'0001'," + sql(issuer)
                + ",5,1,1000000,75,'HIGH'," + sql("$" + ticker) + "," + sql(issuer + " summary")
                + "," + sql(generatedAt) + "," + sql(payload) + ",'alert'," + sql(generatedAt) + ")");
    }

    private static void insertCandidate(JdbcClient jdbc, String id, String payload, String status, String filed) {
        jdbc.sql("""
                INSERT INTO candidates(event_id,payload,base_score,weighted_score,reason_codes,accession,
                    trade_date,filed,created_at,status,updated_at)
                VALUES (:id,:payload,75,75,'[]',:accession,'2026-11-19',:filed,:created,:status,:created)
                """)
                .param("id", id).param("payload", payload).param("accession", "acc-" + id)
                .param("filed", filed).param("created", filed + "T12:00:00.000Z").param("status", status)
                .update();
    }

    private static void insertDelivery(java.sql.Statement statement, String eventId, int chunk, String messageId)
            throws Exception {
        statement.execute("INSERT INTO deliveries(event_id,channel,chunk_index,status,message_id,attempts,updated_at) VALUES ("
                + sql(eventId) + ",'telegram'," + chunk + ",'sent',"
                + (messageId == null ? "NULL" : sql(messageId)) + ",1,'2026-11-22T12:00:00.000Z')");
    }

    private static String sql(String value) {
        return "'" + value.replace("'", "''") + "'";
    }
}
