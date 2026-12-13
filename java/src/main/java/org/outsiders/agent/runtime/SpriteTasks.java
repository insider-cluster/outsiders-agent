package org.outsiders.agent.runtime;

import java.time.Duration;
import java.time.Instant;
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
import java.util.concurrent.ScheduledFuture;
import org.springframework.scheduling.TaskScheduler;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
class SpriteTasks {
    private static final Logger LOGGER = LoggerFactory.getLogger(SpriteTasks.class);
    private final Path socket;
    private final TaskScheduler clocks;

    SpriteTasks(AgentSettings settings, TaskScheduler clocks) {
        this.socket = Path.of(settings.jobs().taskSocket());
        this.clocks = clocks;
    }

    boolean available() {
        return Files.exists(socket);
    }

    Hold acquire(String name, Duration lifetime) throws IOException {
        if (!available()) {
            return new Hold(name);
        }
        String expire = lifetime.toMinutes() + "m";
        String body = "{\"expire\":\"" + expire + "\"}";
        String create = "{\"name\":\"" + name + "\",\"expire\":\"" + expire + "\"}";
        check(createOrRefresh(name, body, create, true));
        var hold = new Hold(name);
        hold.expiresAt = Instant.now().plus(lifetime);
        hold.tick = clocks.scheduleWithFixedDelay(() -> {
            try {
                check(createOrRefresh(name, body, create, false));
                hold.expiresAt = Instant.now().plus(lifetime);
            } catch (IOException failure) {
                LOGGER.warn("Could not refresh Sprite task {}", name);
            }
        }, Instant.now().plusSeconds(60), Duration.ofMinutes(1));
        return hold;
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
        private ScheduledFuture<?> tick;
        private volatile Instant expiresAt;

        Hold(String name) {
            this.name = name;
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
            }, Instant.now().plusSeconds(5));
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

}
