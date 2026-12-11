package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.junit.jupiter.api.Test;
import org.outsiders.agent.rules.Purchase;

class AuthAndStorageIdTest {
    @Test
    void basicAuthMatchesUserAndPassword() {
        String header = "Basic " + Base64.getEncoder()
                .encodeToString("admin:s3cret".getBytes(StandardCharsets.UTF_8));
        assertTrue(HttpPolicy.matches(header, "admin", "s3cret"));
        assertTrue(HttpPolicy.matches("basic " + header.substring(6), "admin", "s3cret"));
        assertFalse(HttpPolicy.matches(header, "admin", "wrong"));
        assertFalse(HttpPolicy.matches(header, "root", "s3cret"));
        assertFalse(HttpPolicy.matches("Basic !!!not-base64!!!", "admin", "s3cret"));
        assertFalse(HttpPolicy.matches("Bearer abc", "admin", "s3cret"));
        assertFalse(HttpPolicy.matches(null, "admin", "s3cret"));
    }

    @Test
    void purchaseStorageIdMatchesTypeScriptRows() {
        var purchase = new Purchase("0001-26-000001", "2026-11-20", "0001234567", "Acme", "ACMR",
                "0007654321", "Jane Doe", "Director", "", true, false, false, "2026-11-19", "P",
                1000, 25.5, "A", 51000, null, false, "US", 25500, 2.0);
        assertEquals("9e0362f6a73128a0523f9321e57e0d1f", AgentStore.purchaseId(purchase));
    }
}
