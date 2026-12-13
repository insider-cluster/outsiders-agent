package org.outsiders.agent.storage;

import java.sql.SQLException;
import liquibase.Liquibase;
import liquibase.change.AbstractChange;
import liquibase.change.AbstractSQLChange;
import liquibase.change.core.RawSQLChange;
import liquibase.change.core.SQLFileChange;
import liquibase.database.jvm.JdbcConnection;
import liquibase.integration.spring.Customizer;
import org.springframework.aot.hint.MemberCategory;
import org.springframework.aot.hint.annotation.RegisterReflection;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
// Liquibase sets XML attributes on the concrete SQL changes and their base classes.
@RegisterReflection(classes = {AbstractChange.class, AbstractSQLChange.class, SQLFileChange.class, RawSQLChange.class},
        memberCategories = {MemberCategory.INVOKE_PUBLIC_METHODS, MemberCategory.ACCESS_DECLARED_FIELDS})
class SchemaConfiguration {
    // Liquibase needs its own tables in the target schema before the first changeset.
    @Bean
    Customizer<Liquibase> prepareSchema(@Value("${spring.liquibase.default-schema}") String schema) {
        if (!schema.matches("[a-z][a-z0-9_]{0,62}")) {
            throw new IllegalArgumentException("Invalid PostgreSQL schema name");
        }
        return liquibase -> {
            var jdbc = (JdbcConnection) liquibase.getDatabase().getConnection();
            var connection = jdbc.getUnderlyingConnection();
            try (var statement = connection.createStatement()) {
                if (!schema.equals(connection.getSchema())) {
                    statement.execute("CREATE SCHEMA IF NOT EXISTS \"" + schema + "\"");
                    connection.setSchema(schema);
                }
            } catch (SQLException error) {
                throw new IllegalStateException("Cannot select PostgreSQL schema " + schema, error);
            }
        };
    }
}
