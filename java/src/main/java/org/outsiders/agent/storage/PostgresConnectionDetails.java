package org.outsiders.agent.storage;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties;
import org.springframework.boot.jdbc.autoconfigure.JdbcConnectionDetails;
import org.springframework.stereotype.Component;
import org.springframework.util.StringUtils;

/** Accept the deployment's PostgreSQL URI alongside standard Spring JDBC settings. */
@Component
final class PostgresConnectionDetails implements JdbcConnectionDetails {
    private final String jdbcUrl;
    private final String username;
    private final String password;

    PostgresConnectionDetails(DataSourceProperties properties, @Value("${DATABASE_URL:}") String database) {
        if (StringUtils.hasText(properties.getUrl()) || database.isBlank()) {
            jdbcUrl = properties.determineUrl();
            username = properties.determineUsername();
            password = properties.determinePassword();
            return;
        }
        URI uri = URI.create(database);
        if (!("postgres".equals(uri.getScheme()) || "postgresql".equals(uri.getScheme())) || uri.getHost() == null) {
            throw new IllegalArgumentException("DATABASE_URL must be a PostgreSQL connection URL");
        }
        String authority = uri.getRawAuthority();
        String host = authority.substring(authority.lastIndexOf('@') + 1);
        String query = uri.getRawQuery();
        if (query == null || query.isBlank()) {
            query = "sslmode=require";
        } else if (!query.matches("(?:.*&)?sslmode=.*")) {
            query += "&sslmode=require";
        }
        jdbcUrl = "jdbc:postgresql://" + host + uri.getRawPath() + "?" + query;
        String[] credentials = uri.getRawUserInfo() == null ? new String[0] : uri.getRawUserInfo().split(":", 2);
        username = credential(properties.getUsername(), credentials, 0);
        password = credential(properties.getPassword(), credentials, 1);
    }

    private static String credential(String configured, String[] credentials, int index) {
        if (StringUtils.hasText(configured) || index >= credentials.length) return configured;
        return URLDecoder.decode(credentials[index].replace("+", "%2B"), StandardCharsets.UTF_8);
    }

    @Override public String getJdbcUrl() { return jdbcUrl; }
    @Override public String getUsername() { return username; }
    @Override public String getPassword() { return password; }
}
