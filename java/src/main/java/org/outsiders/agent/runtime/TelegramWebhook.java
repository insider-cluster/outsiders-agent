package org.outsiders.agent.runtime;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.ObjectMapper;
import java.util.Map;
import org.springframework.context.annotation.Profile;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("agent")
class TelegramWebhook {
    private final AgentSettings settings;
    private final TelegramCommands commands;
    private final ObjectMapper json;

    TelegramWebhook(AgentSettings settings, TelegramCommands commands, ObjectMapper json) {
        this.settings = settings;
        this.commands = commands;
        this.json = json;
    }

    @PostMapping("/telegram/webhook")
    ResponseEntity<?> accept(@RequestHeader(value = "X-Telegram-Bot-Api-Secret-Token", defaultValue = "") String supplied,
                             @RequestBody(required = false) String body) {
        String secret = settings.get("TELEGRAM_WEBHOOK_SECRET", "");
        if (secret.isEmpty()) return JobController.error(404, "webhook_not_configured");
        if (!JobController.equalSecret(supplied, secret)) return JobController.error(401, "unauthorized");
        try {
            if (body == null || body.isBlank()) return JobController.error(400, "invalid_update");
            var update = json.readTree(body);
            return commands.submit(update) ? ResponseEntity.ok(Map.of("ok", true)) : JobController.error(503, "webhook_busy");
        } catch (JacksonException invalid) {
            return JobController.error(400, "invalid_update");
        }
    }
}
