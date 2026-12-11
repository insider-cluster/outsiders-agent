package org.outsiders.agent.runtime;

import java.sql.SQLException;
import javax.sql.DataSource;
import liquibase.Contexts;
import liquibase.Liquibase;
import liquibase.database.jvm.JdbcConnection;
import liquibase.exception.LiquibaseException;
import liquibase.resource.ClassLoaderResourceAccessor;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.stereotype.Service;

/**
 * Applies the Liquibase changelog, then seeds the default reason-code weights.
 * The baseline changeset is idempotent, so it is safe on a schema created by
 * the TypeScript runtime before Liquibase was adopted.
 */
@Service
@Profile("agent")
public class AgentSchema {
    private static final String CHANGELOG = "db/changelog/db.changelog-master.xml";

    private final JdbcTemplate jdbc;
    private final DataSource dataSource;
    private final AgentSettings settings;

    AgentSchema(JdbcTemplate jdbc, DataSource dataSource, AgentSettings settings) {
        this.jdbc = jdbc;
        this.dataSource = dataSource;
        this.settings = settings;
    }

    public void migrate() {
        String expected = settings.get("OUTSIDERS_SCHEMA", "outsiders_agent");
        if (!expected.matches("[a-z][a-z0-9_]{0,62}")) {
            throw new IllegalArgumentException("Invalid PostgreSQL schema name");
        }
        var connection = DataSourceUtils.getConnection(dataSource);
        try {
            try (var statement = connection.createStatement()) {
                var schema = jdbc.queryForObject("SELECT current_schema()", String.class);
                if (!expected.equals(schema)) {
                    Boolean exists = jdbc.queryForObject(
                            "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = ?)",
                            Boolean.class, expected);
                    if (Boolean.TRUE.equals(exists)) {
                        statement.execute("SET search_path TO " + expected);
                    } else {
                        statement.execute("CREATE SCHEMA IF NOT EXISTS " + expected);
                        statement.execute("SET search_path TO " + expected);
                    }
                    schema = jdbc.queryForObject("SELECT current_schema()", String.class);
                }
                if (!expected.equals(schema)) {
                    throw new IllegalStateException("Unexpected PostgreSQL schema: " + schema);
                }
            } catch (SQLException error) {
                throw new IllegalStateException("Could not select PostgreSQL schema " + expected, error);
            }
            var liquibase = new Liquibase(CHANGELOG, new ClassLoaderResourceAccessor(), new JdbcConnection(connection));
            liquibase.getDatabase().setDefaultSchemaName(expected);
            liquibase.update(new Contexts(), new liquibase.LabelExpression());
        } catch (LiquibaseException error) {
            throw new IllegalStateException("Liquibase migration failed", error);
        } finally {
            DataSourceUtils.releaseConnection(connection, dataSource);
        }
        jdbc.update("""
                INSERT INTO weights (code, value, samples, updated_at)
                SELECT code, 1, 0, ? FROM unnest(ARRAY[
                    'cluster', 'single_big', 'top_role', 'first_buy_12m', 'stake_jump', 'price_drop', 'big_trade'
                ]) AS codes(code)
                ON CONFLICT (code) DO NOTHING
                """, AgentSettings.now());
    }
}
