package org.outsiders.agent.runtime;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;

@Validated
@ConfigurationProperties("outsiders")
public record AgentSettings(
        @Valid Edgar edgar, @Valid Agent agent, @Valid Jobs jobs, @Valid Admin admin,
        @Valid Prices prices, Telegram telegram, Llm llm, Connectors connectors,
        String publicBaseUrl, String activeRuleset) {

    public record Edgar(@NotBlank @Pattern(regexp = ".*@.*") String userAgent, String archivesUrl,
                        String atomUrl, @Positive @Max(10) int maxRps, @Positive int concurrency,
                        @Positive int downloadConcurrency, @Positive int maxDocumentsPerPoll, @Positive int maxPages) {}

    public record Agent(boolean enabled, int minScore, @Positive int triageTopK, @Positive int triageMaxCandidates,
                        int alertMinConfidence, int watchlistMinConfidence, boolean feedbackEnabled,
                        int feedbackHorizon, Integer feedbackMinSamples, double learningRate,
                        double weightMin, double weightMax) {
        public Agent {
            if (feedbackMinSamples == null) feedbackMinSamples = 5;
            if (feedbackHorizon != 20 && feedbackHorizon != 40 && feedbackHorizon != 60) {
                throw new IllegalArgumentException("AGENT_FEEDBACK_HORIZON must be 20, 40 or 60");
            }
            if (weightMin > weightMax) throw new IllegalArgumentException("Invalid agent weight range");
        }
    }

    public record Jobs(boolean schedulerEnabled, @Positive int intervalSeconds, @Positive int evalBatchSize,
                       String pollSecret, String taskSocket) {}

    public record Admin(String user, String password, @Positive int maxDays,
                        @Positive int defaultDocumentsPerDay, @Positive int maxDocumentsPerDay) {}

    public record Prices(boolean enabled, @Positive int timeoutMs, @Positive int cacheTtlSeconds,
                         @Positive int lookbackDays) {}

    public record Telegram(String chatId, String allowedChatIds, String botToken, String apiBaseUrl,
                           String gatewayUrl, String webhookUrl, String webhookSecret) {
        public boolean enabled() {
            return !chatId.isBlank() && (!gatewayUrl.isBlank() || !botToken.isBlank());
        }
    }

    public record Llm(String provider, String model, String baseUrl, String apiKey, String sessionId,
                      String reasoningEffort, String ollamaConnectionId) {
        public boolean enabled() {
            return !"disabled".equals(provider) && (!baseUrl.isBlank()
                    || ("ollama".equals(provider) && !ollamaConnectionId.isBlank()));
        }
    }

    public record Connectors(String gatewayUrl, String pineconeApiKey, String pineconeHost,
                             String pineconeConnectionId, String pineconeIndex, String exaApiKey,
                             String exaConnectionId) {}

    private static final DateTimeFormatter ISO_MILLIS = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    public static String timestamp(Instant now) {
        return ISO_MILLIS.format(now);
    }

    public static String now() {
        return timestamp(Instant.now());
    }
}
