package org.outsiders.agent.runtime;

import tools.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.Set;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import jakarta.annotation.PreDestroy;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@Component
public class SignalEvents {
    private final Set<SseEmitter> subscribers = ConcurrentHashMap.newKeySet();
    private final java.util.concurrent.ScheduledExecutorService timer =
            Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().daemon().name("outsiders-sse").factory());

    public SignalEvents() {
        timer.scheduleAtFixedRate(() -> subscribers.forEach(stream ->
                write(stream, "heartbeat", Map.of("t", System.currentTimeMillis()))), 15, 15, TimeUnit.SECONDS);
    }

    public SseEmitter subscribe(Map<String, ?> details) {
        var stream = new SseEmitter(0L);
        subscribers.add(stream);
        stream.onCompletion(() -> subscribers.remove(stream));
        stream.onTimeout(() -> subscribers.remove(stream));
        stream.onError(error -> subscribers.remove(stream));
        write(stream, "hello", details);
        return stream;
    }

    @PreDestroy
    @org.springframework.context.event.EventListener(org.springframework.context.event.ContextClosedEvent.class)
    void close() {
        timer.shutdownNow();
        subscribers.forEach(SseEmitter::complete);
    }

    void publish(JsonNode event) {
        subscribers.forEach(stream -> write(stream, "signal", event));
    }

    public int size() {
        return subscribers.size();
    }

    private void write(SseEmitter stream, String event, Object payload) {
        try {
            stream.send(SseEmitter.event().name(event).data(payload));
        } catch (IOException | IllegalStateException disconnected) {
            subscribers.remove(stream);
            stream.complete();
        }
    }
}
