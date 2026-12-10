package org.outsiders.agent.runtime;

import org.springframework.context.annotation.Profile;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("agent")
public class AgentSchema {
    private final JdbcTemplate jdbc;
    private final AgentSettings settings;

    AgentSchema(JdbcTemplate jdbc, AgentSettings settings) {
        this.jdbc = jdbc;
        this.settings = settings;
    }

    @Transactional
    public void migrate() {
        String expected = settings.get("OUTSIDERS_SCHEMA", settings.mock() ? "outsiders_mock" : "outsiders_agent");
        if (!expected.matches("[a-z][a-z0-9_]{0,62}")) {
            throw new IllegalArgumentException("Invalid PostgreSQL schema name");
        }
        String schema = jdbc.queryForObject("SELECT current_schema()", String.class);
        if (schema == null) {
            jdbc.execute("CREATE SCHEMA IF NOT EXISTS " + expected);
            schema = jdbc.queryForObject("SELECT current_schema()", String.class);
        }
        if (!expected.equals(schema)) {
            throw new IllegalStateException("Unexpected PostgreSQL schema: " + schema);
        }
        jdbc.execute("SELECT pg_advisory_xact_lock(hashtext(current_schema()))");
        jdbc.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
        int version = jdbc.queryForObject("SELECT COALESCE(MAX(version), 0) FROM schema_migrations", Integer.class);
        if (version > 6) {
            throw new IllegalStateException("Database schema version " + version + " is newer than this agent");
        }
        if (version < 6) {
            jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<Void>) connection -> {
                new ResourceDatabasePopulator(new ClassPathResource("agent-schema.sql")).populate(connection);
                return null;
            });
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
