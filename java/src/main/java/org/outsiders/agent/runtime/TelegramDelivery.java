package org.outsiders.agent.runtime;

import tools.jackson.databind.JsonNode;
import java.io.IOException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import org.outsiders.agent.rules.DetectionRules;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;

@Service
@Profile("agent")
class TelegramDelivery {
    record Outcome(int delivered, int failed) {}

    private static final int LIMIT = 4096;
    private final AgentStore store;
    private final AgentHttp http;
    private final AgentSettings settings;

    TelegramDelivery(AgentStore store, AgentHttp http, AgentSettings settings) {
        this.store = store;
        this.http = http;
        this.settings = settings;
    }

    Outcome drain(int limit) throws InterruptedException {
        return drain("", limit);
    }

    Outcome drainFor(List<String> eventIds) throws InterruptedException {
        int delivered = 0;
        int failed = 0;
        for (String eventId : eventIds) {
            Outcome outcome = drain(eventId, 1);
            delivered += outcome.delivered();
            failed += outcome.failed();
        }
        return new Outcome(delivered, failed);
    }

    private Outcome drain(String eventId, int limit) throws InterruptedException {
        int delivered = 0;
        int failed = 0;
        for (int count = 0; count < limit; count++) {
            var next = store.claim(eventId);
            if (next.isEmpty()) {
                break;
            }
            var claim = next.get();
            try {
                if (deliver(claim)) {
                    delivered++;
                }
                store.finish(claim, false);
            } catch (IOException | RuntimeException error) {
                failed++;
                store.finish(claim, true);
            } catch (InterruptedException shutdown) {
                store.finish(claim, true);
                throw shutdown;
            }
        }
        return new Outcome(delivered, failed);
    }

    private boolean deliver(AgentStore.Claim claim) throws IOException, InterruptedException {
        String chat = settings.get("TELEGRAM_CHAT_ID", "");
        String gateway = settings.get("TELEGRAM_GATEWAY_URL", "").replaceFirst("/+$", "");
        String token = settings.get("TELEGRAM_BOT_TOKEN", "");
        if (!claim.send() || !settings.mock() && (chat.isEmpty() || gateway.isEmpty() && token.isEmpty())) {
            store.recordChunk(claim.eventId(), 0, "skipped", null, claim.send()
                    ? "TELEGRAM_CHAT_ID and TELEGRAM_BOT_TOKEN or TELEGRAM_GATEWAY_URL are not set"
                    : "Historical analysis: Telegram delivery disabled");
            return false;
        }
        String base = gateway.isEmpty() ? "https://api.telegram.org/bot" + token : gateway;
        String endpoint = base.endsWith("/sendMessage") ? base : base + "/sendMessage";
        var sent = new HashSet<>(store.sentChunks(claim.eventId()));
        var chunks = claim.chunks() == null ? formatChunks(claim.payload()) : claim.chunks();
        for (int index = 0; index < chunks.size(); index++) {
            if (sent.contains(index)) {
                continue;
            }
            if (settings.mock()) {
                store.recordChunk(claim.eventId(), index, "mock", null, null);
                continue;
            }
            try {
                var result = http.post(endpoint, Map.of(), Map.of("chat_id", chat, "text", chunks.get(index),
                        "parse_mode", "HTML", "disable_web_page_preview", true), Duration.ofSeconds(20));
                if (!result.path("ok").asBoolean()) {
                    throw new IOException("Telegram rejected the message");
                }
                store.recordChunk(claim.eventId(), index, "sent", result.path("result").path("message_id").asText(""), null);
            } catch (IOException | IllegalArgumentException error) {
                store.recordChunk(claim.eventId(), index, "failed", null, "Telegram send failed");
                throw error;
            }
            if (index < chunks.size() - 1) {
                Thread.sleep(500);
            }
        }
        return true;
    }

    static List<String> formatChunks(JsonNode event) {
        String title = event.path("title").asText(event.path("issuer_name").asText("New signal"));
        String priority = event.path("priority").asText("MEDIUM");
        int count = event.path("insider_count").asInt();
        String label = event.path("kind").asText().startsWith("cluster") ? "BUYING CLUSTER" : "SIGNIFICANT PURCHASE";
        var parts = new ArrayList<String>();
        var header = new StringBuilder("<b>").append(escape(title)).append("</b>\n").append(label)
                .append(" · <b>").append(escape(priority)).append("</b> · ").append(count).append(" insider")
                .append(count == 1 ? "" : "s").append(" · ")
                .append(DetectionRules.money(event.path("total_value").asDouble()));
        if (event.path("window_days").asInt() != 0) {
            header.append(" · ").append(event.path("window_days").asInt()).append(" days");
        }
        String trade = event.path("trade_date").asText("");
        if (trade.isEmpty()) {
            for (var member : event.path("members")) {
                String date = member.path("lastDate").asText("");
                if (trade.compareTo(date) < 0) {
                    trade = date;
                }
            }
        }
        String filed = event.path("filing_date").asText("");
        if (!trade.isEmpty()) {
            header.append("\nTrade date: ").append(escape(DetectionRules.shortDate(trade)));
        }
        if (!filed.isEmpty()) {
            header.append("\nFiling date: ").append(escape(DetectionRules.shortDate(filed)));
        }
        parts.addAll(List.of(header.toString(), "", escape(event.path("summary").asText().strip())));
        String explanation = event.path("explanation").asText("");
        if (!explanation.isEmpty()) {
            parts.addAll(List.of("", "<i>" + escape(explanation.strip()) + "</i>"));
        }
        var news = event.path("news");
        if (!news.isEmpty()) {
            parts.addAll(List.of("", "<b>News:</b>"));
            for (int index = 0; index < Math.min(3, news.size()); index++) {
                var item = news.get(index);
                String labelText = escape(item.path("title").asText());
                String url = item.path("url").asText();
                parts.add("• " + (url.matches("(?is)^https?://.+") ? link(url, labelText) : labelText));
            }
        }
        var similar = event.path("similar");
        if (!similar.isEmpty()) {
            parts.addAll(List.of("", "<b>Already seen:</b>"));
            for (int index = 0; index < Math.min(3, similar.size()); index++) {
                var item = similar.get(index);
                parts.add("• " + escape(item.path("ticker").asText("signal")) + " · score " + item.path("score").asInt());
            }
        }
        String sec = event.path("sec_url").asText("");
        if (!sec.isEmpty()) {
            parts.addAll(List.of("", link(sec, "SEC filing")));
        }
        if ("HIGH".equals(priority)) {
            parts.add("<i>High-priority signal: always verify the SEC filing.</i>");
        }
        parts.addAll(List.of("", "<i>Information, not financial advice. Source: Form 4 filings submitted to the SEC.</i>"));
        return split(String.join("\n", parts).strip());
    }

    private static List<String> split(String text) {
        if (text.length() <= LIMIT) {
            return List.of(text);
        }
        var chunks = new ArrayList<String>();
        var current = new ArrayList<String>();
        int size = 0;
        for (String original : text.split("\n", -1)) {
            String line = original;
            while (line.length() > LIMIT) {
                if (!current.isEmpty()) {
                    chunks.add(String.join("\n", current));
                    current.clear();
                    size = 0;
                }
                int end = Character.isHighSurrogate(line.charAt(LIMIT - 1)) ? LIMIT - 1 : LIMIT;
                chunks.add(line.substring(0, end));
                line = line.substring(end);
            }
            if (size + line.length() + (current.isEmpty() ? 0 : 1) > LIMIT) {
                chunks.add(String.join("\n", current));
                current.clear();
                size = 0;
            }
            size += line.length() + (current.isEmpty() ? 0 : 1);
            current.add(line);
        }
        if (!current.isEmpty()) {
            chunks.add(String.join("\n", current));
        }
        return chunks;
    }

    private static String link(String url, String escapedText) {
        return "<a href=\"" + escape(url) + "\">" + escapedText + "</a>";
    }

    private static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&#39;");
    }
}
