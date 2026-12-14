package org.outsiders.agent.runtime;

import com.zaxxer.hikari.HikariDataSource;
import java.net.URI;
import java.sql.DriverManager;
import java.util.UUID;
import javax.sql.DataSource;
import liquibase.Contexts;
import liquibase.LabelExpression;
import liquibase.Liquibase;
import liquibase.database.jvm.JdbcConnection;
import liquibase.resource.ClassLoaderResourceAccessor;
import org.junit.jupiter.api.Assumptions;

/**
 * Disposable-schema harness for database-backed admin tests. Runs only with
 * TEST_DATABASE_URL set, like LiquibaseMigrationTest.
 */
public final class AdminSearchTestSupport {
    private static final String CHANGELOG = "db/changelog/db.changelog-master.xml";

    private AdminSearchTestSupport() {}

    public record Database(String jdbcUrl, String user, String password) {
        public java.sql.Connection connection() throws Exception {
            return DriverManager.getConnection(jdbcUrl, user, password);
        }

        public DataSource dataSource(String schema) {
            var dataSource = new HikariDataSource();
            dataSource.setJdbcUrl(jdbcUrl);
            dataSource.setUsername(user);
            dataSource.setPassword(password);
            dataSource.setSchema(schema);
            dataSource.setMaximumPoolSize(2);
            return dataSource;
        }

    }

    public static Database connectOrSkip() {
        var database = connect();
        Assumptions.assumeTrue(database != null, "TEST_DATABASE_URL is not set");
        return database;
    }

    static Database connect() {
        String url = System.getenv("TEST_DATABASE_URL");
        if (url == null || url.isBlank()) return null;
        var uri = URI.create(url);
        String path = uri.getRawPath().startsWith("/") ? uri.getRawPath().substring(1) : uri.getRawPath();
        String authority = uri.getRawAuthority().substring(uri.getRawAuthority().lastIndexOf('@') + 1);
        String jdbc = "jdbc:postgresql://" + authority + "/" + path;
        var info = uri.getRawUserInfo() == null ? new String[0] : uri.getRawUserInfo().split(":", 2);
        String user = info.length > 0 ? java.net.URLDecoder.decode(info[0], java.nio.charset.StandardCharsets.UTF_8) : "postgres";
        String password = info.length > 1 ? java.net.URLDecoder.decode(info[1], java.nio.charset.StandardCharsets.UTF_8) : "";
        return new Database(jdbc, user, password);
    }

    public static String freshSchema(Database database) throws Exception {
        String schema = "admin_search_test_" + UUID.randomUUID().toString().replace("-", "");
        try (var connection = database.connection()) {
            connection.createStatement().execute("CREATE SCHEMA " + schema);
        }
        update(database, schema);
        return schema;
    }

    static void update(Database database, String schema) throws Exception {
        try (var connection = database.connection()) {
            connection.createStatement().execute("SET search_path TO " + schema);
            var liquibase = new Liquibase(CHANGELOG, new ClassLoaderResourceAccessor(), new JdbcConnection(connection));
            liquibase.getDatabase().setDefaultSchemaName(schema);
            liquibase.update(new Contexts(), new LabelExpression());
        }
    }

    public static void drop(Database database, String schema) {
        try (var connection = database.connection();
             var statement = connection.createStatement()) {
            statement.execute("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
        } catch (Exception ignored) {
            // Test schemas are disposable; a failed cleanup must not hide the result.
        }
    }
}
