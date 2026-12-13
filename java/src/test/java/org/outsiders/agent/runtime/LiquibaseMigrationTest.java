package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.net.URI;
import java.sql.DriverManager;
import java.util.ArrayList;
import java.util.UUID;
import liquibase.Contexts;
import liquibase.LabelExpression;
import liquibase.Liquibase;
import liquibase.database.jvm.JdbcConnection;
import liquibase.resource.ClassLoaderResourceAccessor;
import org.junit.jupiter.api.Test;

/**
 * Runs only with TEST_DATABASE_URL set (for example in CI or against a local
 * disposable PostgreSQL). Skipped otherwise so `mvn test` needs no database.
 */
class LiquibaseMigrationTest {
    private static final String CHANGELOG = "db/changelog/db.changelog-master.xml";

    @Test
    void migratesEmptySchemaAndIsIdempotent() throws Exception {
        var database = connect();
        assumeTrue(database != null);
        String schema = "liquibase_test_" + UUID.randomUUID().toString().replace("-", "");
        try (var connection = database.connection()) {
            connection.createStatement().execute("CREATE SCHEMA " + schema);
        }
        try {
            update(schema);
            update(schema);
            var versions = queryStrings(schema, "SELECT version::text FROM schema_migrations ORDER BY version");
            assertEquals(java.util.List.of("1", "2", "3", "4", "5", "6"), versions);
            assertTrue(tableExists(schema, "databasechangelog"));
            assertTrue(tableExists(schema, "purchases"));
            assertTrue(tableExists(schema, "delivery_outbox"));
            assertTrue(tableExists(schema, "live_filings"));
            assertTrue(tableExists(schema, "candidates"));
        } finally {
            drop(database, schema);
        }
    }

    @Test
    void migratesPreExistingPartialSchemaWithoutLosingTables() throws Exception {
        var database = connect();
        assumeTrue(database != null);
        String schema = "liquibase_legacy_" + UUID.randomUUID().toString().replace("-", "");
        try (var connection = database.connection();
             var statement = connection.createStatement()) {
            statement.execute("CREATE SCHEMA " + schema);
            statement.execute("SET search_path TO " + schema);
            statement.execute("CREATE TABLE signals (event_id TEXT PRIMARY KEY, ticker TEXT, generated_at TEXT)");
            statement.execute("CREATE TABLE purchases (id TEXT PRIMARY KEY, issuer_cik TEXT, owner_cik TEXT, trade_date TEXT, code TEXT, filed TEXT)");
        }
        try {
            update(schema);
            assertTrue(tableExists(schema, "signals"));
            assertTrue(tableExists(schema, "candidates"));
            assertTrue(tableExists(schema, "delivery_outbox"));
            assertTrue(columnExists(schema, "candidates", "correlation_update"));
            assertTrue(columnExists(schema, "candidates", "delivery_policy"));
        } finally {
            drop(database, schema);
        }
    }

    private record Database(String jdbcUrl, String user, String password) {
        java.sql.Connection connection() throws Exception {
            return DriverManager.getConnection(jdbcUrl, user, password);
        }
    }

    private static Database connect() {
        String url = System.getenv("TEST_DATABASE_URL");
        if (url == null || url.isBlank()) {
            return null;
        }
        var uri = URI.create(url);
        String path = uri.getRawPath().startsWith("/") ? uri.getRawPath().substring(1) : uri.getRawPath();
        String authority = uri.getRawAuthority().substring(uri.getRawAuthority().lastIndexOf('@') + 1);
        String jdbc = "jdbc:postgresql://" + authority + "/" + path;
        var info = uri.getRawUserInfo() == null ? new String[0] : uri.getRawUserInfo().split(":", 2);
        String user = info.length > 0 ? java.net.URLDecoder.decode(info[0], java.nio.charset.StandardCharsets.UTF_8) : "postgres";
        String password = info.length > 1 ? java.net.URLDecoder.decode(info[1], java.nio.charset.StandardCharsets.UTF_8) : "";
        return new Database(jdbc, user, password);
    }

    private void update(String schema) throws Exception {
        var database = connect();
        try (var connection = database.connection()) {
            connection.createStatement().execute("SET search_path TO " + schema);
            var liquibase = new Liquibase(CHANGELOG, new ClassLoaderResourceAccessor(), new JdbcConnection(connection));
            liquibase.getDatabase().setDefaultSchemaName(schema);
            liquibase.update(new Contexts(), new LabelExpression());
        }
    }

    private java.util.List<String> queryStrings(String schema, String sql) throws Exception {
        var database = connect();
        var values = new ArrayList<String>();
        try (var connection = database.connection();
             var statement = connection.createStatement()) {
            statement.execute("SET search_path TO " + schema);
            var rows = statement.executeQuery(sql);
            while (rows.next()) {
                values.add(rows.getString(1));
            }
        }
        return values;
    }

    private boolean tableExists(String schema, String table) throws Exception {
        return !queryStrings(schema,
                "SELECT table_name FROM information_schema.tables WHERE table_schema = '" + schema
                        + "' AND table_name = '" + table + "'").isEmpty();
    }

    private boolean columnExists(String schema, String table, String column) throws Exception {
        return !queryStrings(schema,
                "SELECT column_name FROM information_schema.columns WHERE table_schema = '" + schema
                        + "' AND table_name = '" + table + "' AND column_name = '" + column + "'").isEmpty();
    }

    private void drop(Database database, String schema) {
        try (var connection = database.connection();
             var statement = connection.createStatement()) {
            statement.execute("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
        } catch (Exception ignored) {
            // Test schemas are disposable; a failed cleanup must not hide the result.
        }
    }
}
