package org.outsiders.agent.edgar;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;

class SecClientTest {
    private static final String INDEX = """
            Form Type   Company              CIK       Date Filed   File Name
            ---------
            4           Acme Corporation     1234567   20261120     edgar/data/1234567/0001-26-000001.txt
            4/A         Acme Corporation     1234567   20261120     edgar/data/1234567/0001-26-000002.txt
            8-K         Acme Corporation     1234567   20261120     edgar/data/1234567/0001-26-000003.txt
            """;

    @Test
    void captureHonorsRetryAfterAndTreatsAccessDeniedAsMissing() throws Exception {
        var attempts = new CopyOnWriteArrayList<Long>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            try (exchange) {
                if (path.endsWith("form.20261120.idx")) {
                    respond(exchange, 200, INDEX);
                } else if (path.endsWith("0001-26-000001.txt")) {
                    attempts.add(System.currentTimeMillis());
                    if (attempts.size() == 1) {
                        exchange.getResponseHeaders().set("Retry-After", "1");
                        exchange.sendResponseHeaders(429, -1);
                    } else {
                        respond(exchange, 200, fixture("purchase.xml"));
                    }
                } else if (path.endsWith("0001-26-000002.txt")) {
                    respond(exchange, 403, "<Error><Code>AccessDenied</Code></Error>");
                } else {
                    exchange.sendResponseHeaders(404, -1);
                }
            }
        });
        server.start();
        try {
            var client = new SecClient("http://127.0.0.1:" + server.getAddress().getPort() + "/Archives/",
                    "Outsiders Test test@example.com", 10, 2);
            var capture = client.captureDay(LocalDate.parse("2026-11-20"), 10);
            assertEquals(1, capture.indexRows() == 3 ? 1 : 0);
            assertEquals(2, capture.form4Filings());
            assertEquals(2, capture.documents());
            assertEquals(0, capture.documentErrors());
            assertEquals(1, capture.filings().size());
            assertEquals(1, capture.purchases().size());
            assertEquals(2, attempts.size());
            assertTrue(attempts.get(1) - attempts.get(0) >= 950, "retry must honor Retry-After");
        } finally {
            server.stop(0);
        }
    }

    @Test
    void captureAppliesDocumentLimitAndCountsBlockedDocuments() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            try (exchange) {
                if (path.endsWith("form.20261120.idx")) {
                    respond(exchange, 200, INDEX);
                } else {
                    respond(exchange, 403, "Automated tool blocked");
                }
            }
        });
        server.start();
        try {
            var client = new SecClient("http://127.0.0.1:" + server.getAddress().getPort() + "/Archives/",
                    "Outsiders Test test@example.com", 10, 2);
            var capture = client.captureDay(LocalDate.parse("2026-11-20"), 1);
            assertEquals(1, capture.documents());
            assertEquals(1, capture.documentErrors());
            assertEquals(List.of(), capture.purchases());
        } finally {
            server.stop(0);
        }
    }

    private static void respond(com.sun.net.httpserver.HttpExchange exchange, int status, String body) throws java.io.IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    private static String fixture(String name) throws java.io.IOException {
        try (var stream = Objects.requireNonNull(SecClientTest.class.getResourceAsStream("/fixtures/" + name))) {
            return new String(stream.readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
