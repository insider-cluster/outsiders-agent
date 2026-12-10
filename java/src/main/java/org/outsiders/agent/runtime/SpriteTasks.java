package org.outsiders.agent.runtime;

import jakarta.annotation.PreDestroy;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.channels.Channels;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("agent")
class SpriteTasks {
    private static final Logger LOGGER = LoggerFactory.getLogger(SpriteTasks.class);
    private final Path socket;
    private final java.util.concurrent.ScheduledExecutorService clocks =
            Executors.newScheduledThreadPool(2, Thread.ofPlatform().daemon().name("outsiders-sprite", 0).factory());

    SpriteTasks(AgentSettings settings) {
        this.socket = Path.of(settings.get("SPRITE_TASK_SOCKET", "/.sprite/api.sock"));
    }

    boolean available() {
        return Files.exists(socket);
    }

    Hold acquire(String name, String expire) throws IOException {
        if (!available()) {
            return new Hold(name, null, null);
        }
        String body = "{\"expire\":\"" + expire + "\"}";
        String create = "{\"name\":\"" + name + "\",\"expire\":\"" + expire + "\"}";
        check(createOrRefresh(name, body, create, true));
        var tick = clocks.scheduleWithFixedDelay(() -> {
            try {
                check(createOrRefresh(name, body, create, false));
            } catch (IOException failure) {
                LOGGER.warn("Could not refresh Sprite task {}", name);
            }
        }, 60, 60, TimeUnit.SECONDS);
        return new Hold(name, tick, java.time.Instant.now().plus(parseExpiry(expire)));
    }

    private static java.time.Duration parseExpiry(String expire) {
        try {
            if (expire.endsWith("m")) {
                return java.time.Duration.ofMinutes(Long.parseLong(expire.substring(0, expire.length() - 1)));
            }
            if (expire.endsWith("s")) {
                return java.time.Duration.ofSeconds(Long.parseLong(expire.substring(0, expire.length() - 1)));
            }
        } catch (NumberFormatException ignored) {
            // Fall through to the default lease length.
        }
        return java.time.Duration.ofMinutes(5);
    }

    private int createOrRefresh(String name, String body, String create, boolean start) throws IOException {
        if (start) {
            int status = request("POST", "/v1/tasks", create);
            return status == 409 ? request("PUT", "/v1/tasks/" + name, body) : status;
        }
        int status = request("PUT", "/v1/tasks/" + name, body);
        return status == 404 ? request("POST", "/v1/tasks", create) : status;
    }

    final class Hold implements AutoCloseable {
        private final String name;
        private final ScheduledFuture<?> tick;
        private final java.time.Instant expiresAt;

        Hold(String name, ScheduledFuture<?> tick, java.time.Instant expiresAt) {
            this.name = name;
            this.tick = tick;
            this.expiresAt = expiresAt;
        }

        boolean active() {
            return tick != null && !tick.isCancelled();
        }

        java.time.Instant expiresAt() {
            return expiresAt;
        }

        @Override
        public void close() {
            if (tick != null) {
                tick.cancel(true);
                try {
                    request("DELETE", "/v1/tasks/" + name, "");
                } catch (IOException unavailable) {
                    LOGGER.warn("Could not release Sprite task {}", name);
                }
            }
        }
    }

    private int request(String method, String path, String body) throws IOException {
        try (var connection = SocketChannel.open(StandardProtocolFamily.UNIX)) {
            var timeout = clocks.schedule(() -> {
                try {
                    connection.close();
                } catch (IOException ignored) {
                    // Closing aborts a blocked management request.
                }
            }, 5, TimeUnit.SECONDS);
            try {
                connection.connect(UnixDomainSocketAddress.of(socket));
                var bytes = StandardCharsets.UTF_8.encode(method + " " + path + " HTTP/1.1\r\nHost: sprite\r\nConnection: close\r\n"
                        + "Content-Length: " + body.getBytes(StandardCharsets.UTF_8).length + "\r\n"
                        + (body.isEmpty() ? "" : "Content-Type: application/json\r\n") + "\r\n" + body);
                while (bytes.hasRemaining()) {
                    connection.write(bytes);
                }
                var input = new BufferedReader(new InputStreamReader(Channels.newInputStream(connection), StandardCharsets.US_ASCII));
                String status = input.readLine();
                if (status == null || !status.matches("HTTP/1\\.[01] \\d{3}(?: .*)?")) {
                    throw new IOException("Invalid Sprite management response");
                }
                return Integer.parseInt(status.substring(9, 12));
            } finally {
                timeout.cancel(false);
            }
        }
    }

    private static void check(int status) throws IOException {
        if (status < 200 || status >= 300) {
            throw new IOException("Sprite task HTTP " + status);
        }
    }

    @PreDestroy
    void stop() {
        clocks.shutdownNow();
    }
}
