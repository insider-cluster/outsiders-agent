package org.outsiders.agent.edgar;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Objects;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class Form4ParserTest {
    private final Form4Parser parser = new Form4Parser();
    private final Form4Parser.Filing filing = new Form4Parser.Filing("0001-26-000001", "2026-11-20", "US");

    @ParameterizedTest
    @CsvSource({"purchase.xml, P, 25500, 2.0", "sale.xml, S, 20000, -1.0", "multi-signer.xml, P, 10000, 10.0"})
    void normalizesOpenMarketTransactions(String name, String code, double amount, double stakeChange) throws IOException {
        var purchase = parser.parse(fixture(name), filing, true).getFirst();
        assertEquals(code, purchase.code());
        assertEquals(amount, purchase.value());
        assertEquals(stakeChange, purchase.stakeChangePct());
        assertEquals("ACMR", purchase.ticker());
        assertEquals(filing.filed(), purchase.filed());
    }

    @Test
    void unwrapsSubmissionAndIgnoresDerivativePurchases() throws IOException {
        String xml = fixture("purchase.xml");
        assertEquals(1, parser.parse(xml, filing, true).size());
        assertEquals(parser.parse(xml, filing, true),
                parser.parse("<SEC-DOCUMENT>\n<XML>" + xml + "</XML>\n</SEC-DOCUMENT>", filing, true));
        assertEquals(0, parser.parse(fixture("option-grant.xml"), filing, true).size());
    }

    @Test
    void rejectsMalformedXmlAndDtds() throws IOException {
        String malformed = "<ownershipDocument><issuer></ownershipDocument>";
        assertEquals(0, parser.parse(malformed, filing, false).size());
        assertThrows(IllegalArgumentException.class, () -> parser.parse(malformed, filing, true));

        String xml = fixture("purchase.xml");
        String withDtd = xml.substring(0, xml.indexOf("<ownershipDocument"))
                + "<!DOCTYPE ownershipDocument []>\n" + xml.substring(xml.indexOf("<ownershipDocument"));
        assertThrows(IllegalArgumentException.class, () -> parser.parse(withDtd, filing, true));
    }

    private static String fixture(String name) throws IOException {
        try (var stream = Objects.requireNonNull(Form4ParserTest.class.getResourceAsStream("/fixtures/" + name))) {
            return new String(stream.readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
