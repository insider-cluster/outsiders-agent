package org.outsiders.agent.runtime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import org.junit.jupiter.api.Test;
import org.outsiders.agent.rules.Purchase;

class StorageIdTest {
    @Test
    void purchaseStorageIdMatchesTypeScriptRows() {
        var purchase = new Purchase("0001-26-000001", "2026-11-20", "0001234567", "Acme", "ACMR",
                "0007654321", "Jane Doe", "Director", "", true, false, false, "2026-11-19", "P",
                1000, 25.5, "A", 51000, null, false, "US", 25500, 2.0);
        assertEquals("9e0362f6a73128a0523f9321e57e0d1f", AgentStore.purchaseId(purchase));
    }
}
