package org.outsiders.agent.runtime;

import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

@RestController
class TelegramWebhook {
    private final TelegramCommands commands;

    TelegramWebhook(TelegramCommands commands) { this.commands = commands; }

    @PostMapping("/telegram/webhook")
    ResponseEntity<?> accept(@RequestBody JsonNode update) {
        return commands.submit(update) ? ResponseEntity.ok(Map.of("ok", true)) : ApiErrors.error(503, "webhook_busy");
    }
}
