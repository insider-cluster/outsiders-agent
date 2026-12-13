package org.outsiders.agent.runtime;

import tools.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.Set;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@Component
public class SignalEvents {
    private final Set<SseEmitter> subscribers = ConcurrentHashMap.newKeySet();
    @Scheduled(initialDelay = 15, fixedRate = 15, timeUnit = TimeUnit.SECONDS)
    void heartbeat() {
        subscribers.forEach(stream -> write(stream, "heartbeat", Map.of("t", System.currentTimeMillis())));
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

    @EventListener(ContextClosedEvent.class)
    void close() {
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
