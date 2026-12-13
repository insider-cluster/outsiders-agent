package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class TelegramDeliveryTest {
    @Test
    void escapesContentAndDoesNotLinkNonHttpNewsUrls() {
        var payload = JsonMapper.builder().build().createObjectNode()
                .put("title", "Acme <&>").put("summary", "Insider's purchase")
                .put("kind", "cluster_usa").put("insider_count", 3).put("total_value", 500_000);
        payload.putArray("news").addObject().put("title", "Untrusted headline").put("url", "file:///news");

        String text = TelegramDelivery.formatChunks(payload).getFirst();
        assertTrue(text.contains("<b>Acme &lt;&amp;&gt;</b>"));
        assertTrue(text.contains("Insider&#39;s purchase"));
        assertTrue(text.contains("Untrusted headline"));
        assertFalse(text.contains("file:///news"));
    }

    @Test
    void chunksStayWithinLimitWithoutBreakingEmoji() {
        var payload = JsonMapper.builder().build().createObjectNode().put("summary", "x".repeat(4095) + "😀".repeat(20));
        var chunks = TelegramDelivery.formatChunks(payload);
        assertTrue(chunks.size() > 1);
        assertTrue(chunks.stream().allMatch(chunk -> chunk.length() <= 4096));
        assertTrue(chunks.stream().noneMatch(chunk -> !chunk.isEmpty()
                && (Character.isHighSurrogate(chunk.charAt(chunk.length() - 1)) || Character.isLowSurrogate(chunk.charAt(0)))));
    }
}
