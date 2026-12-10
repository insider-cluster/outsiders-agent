package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;
import tools.jackson.databind.json.JsonMapper;
import org.outsiders.agent.market.YahooMarketData;

class PriceEnrichmentTest {
    @Test
    void snapshotsStayAvailableWhileYahooIsWaitingAndSuccessfulPriceIsCached() throws Exception {
        var requestArrived = new CountDownLatch(1);
        var releaseYahoo = new CountDownLatch(1);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/ACMR", exchange -> {
            requestArrived.countDown();
            try (exchange) {
                if (!releaseYahoo.await(10, TimeUnit.SECONDS)) {
                    exchange.sendResponseHeaders(504, -1);
                    return;
                }
                var body = """
                        {"chart":{"result":[{"timestamp":[1796083200,1796169600],"indicators":
                        {"quote":[{"close":[100,80]}]}}]}}
                        """.getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
            }
        });
        server.start();

        var environment = new StandardEnvironment();
        environment.getPropertySources().addFirst(new MapPropertySource("test",
                Map.of("MOCK_MODE", "false", "PRICE_ENRICH_ENABLED", "true",
                        "PRICE_TIMEOUT_MS", "12000", "PRICE_CACHE_TTL_SECONDS", "900")));
        var json = JsonMapper.builder().build();
        var market = new YahooMarketData(json, "http://127.0.0.1:" + server.getAddress().getPort());
        var prices = new PriceEnrichment(market, new AgentSettings(environment), json);

        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var price = executor.submit(() -> prices.change("ACMR"));
            try {
                assertTrue(requestArrived.await(5, TimeUnit.SECONDS));
                var pendingStatus = executor.submit(prices::status).get(2, TimeUnit.SECONDS);
                assertEquals(1, pendingStatus.path("requests").asInt());
                assertTrue(pendingStatus.path("last_change1m").isNull());
            } finally {
                releaseYahoo.countDown();
            }
            assertEquals(-20.0, price.get(5, TimeUnit.SECONDS));
            assertEquals(-20.0, prices.change("acmr"));
            assertEquals(1, prices.status().path("cache_hits").asInt());
        } finally {
            server.stop(0);
        }
    }
}
