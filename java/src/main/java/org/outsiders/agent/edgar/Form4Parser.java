package org.outsiders.agent.edgar;

import java.io.IOException;
import java.io.StringReader;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;
import org.outsiders.agent.rules.Purchase;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.helpers.DefaultHandler;

public final class Form4Parser {
    public record Filing(String accession, String filed, String market) {}

    private static final Pattern XML_BLOCK = Pattern.compile("<XML>(.*?)</XML>", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern PLAN_MENTION = Pattern.compile("10b5-1", Pattern.CASE_INSENSITIVE);
    private static final Set<String> TRUE_VALUES = Set.of("1", "true", "yes");
    private static final Pattern DECIMAL = Pattern.compile("[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?");

    public List<Purchase> parse(String text, Filing filing, boolean requireDocument) {
        var wrapper = XML_BLOCK.matcher(text);
        String xml = (wrapper.find() ? wrapper.group(1) : text).strip();
        Element root;
        try {
            root = parseDocument(xml);
        } catch (SAXException | IOException invalid) {
            return invalid(requireDocument, invalid);
        }

        var issuer = child(root, "issuer");
        var owners = children(root, "reportingOwner").stream().filter(Form4Parser::hasFields).toList();
        if (!hasFields(issuer) || owners.isEmpty()) {
            return invalid(requireDocument, null);
        }
        var owner = owners.getFirst();
        String ownerCik = text(owner, "reportingOwnerId", "rptOwnerCik");
        String ownerName = text(owner, "reportingOwnerId", "rptOwnerName");
        if (owners.size() > 1) {
            ownerName += " (+" + (owners.size() - 1) + ")";
        }
        var relationship = child(owner, "reportingOwnerRelationship");
        boolean director = flag(relationship, "isDirector");
        boolean officer = flag(relationship, "isOfficer");
        boolean tenPercent = flag(relationship, "isTenPercentOwner");
        String officerTitle = text(relationship, "officerTitle");
        String role = role(officer, officerTitle, director, tenPercent);
        boolean plan = flag(root, "aff10b5One") || PLAN_MENTION.matcher(xml).find();

        String issuerCik = text(issuer, "issuerCik");
        String issuerName = text(issuer, "issuerName");
        String ticker = upper(text(issuer, "issuerTradingSymbol"));
        if ("NONE".equals(ticker)) {
            ticker = "";
        }

        var rows = new ArrayList<Purchase>();
        for (var transaction : children(child(root, "nonDerivativeTable"), "nonDerivativeTransaction")) {
            String code = upper(text(transaction, "transactionCoding", "transactionCode"));
            if (!"P".equals(code) && !"S".equals(code)) {
                continue;
            }
            var amounts = child(transaction, "transactionAmounts");
            double shares = number(amounts, "transactionShares");
            double price = number(amounts, "transactionPricePerShare");
            String acquiredDisposed = upper(text(amounts, "transactionAcquiredDisposedCode"));
            double sharesAfter = number(transaction, "postTransactionAmounts", "sharesOwnedFollowingTransaction");
            var nature = child(transaction, "ownershipNature");
            String ownershipType = upper(text(nature, "directOrIndirectOwnership"));
            var ownership = switch (ownershipType) {
                case "D", "I" -> new Purchase.Ownership(ownershipType, text(nature, "natureOfOwnership"),
                        text(transaction, "securityTitle"));
                default -> null;
            };
            double before = "D".equals(acquiredDisposed) ? sharesAfter + shares : sharesAfter - shares;
            double delta = "D".equals(acquiredDisposed) ? -shares : shares;
            Double stakeChange = before > 0 ? round(delta / before * 1000) / 10 : null;
            double value = round(shares * price * 100) / 100;
            rows.add(new Purchase(filing.accession(), filing.filed(), issuerCik, issuerName, ticker, ownerCik,
                    ownerName, role, officerTitle, director, officer, tenPercent, text(transaction, "transactionDate"),
                    code, shares, price, acquiredDisposed, sharesAfter, ownership, plan, filing.market(), value, stakeChange));
        }
        return rows;
    }

    private static Element parseDocument(String xml) throws SAXException, IOException {
        try {
            var factory = DocumentBuilderFactory.newDefaultInstance();
            factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
            factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
            var parser = factory.newDocumentBuilder();
            parser.setErrorHandler(new DefaultHandler());
            return parser.parse(new InputSource(new StringReader(xml))).getDocumentElement();
        } catch (ParserConfigurationException error) {
            throw new IllegalStateException("Could not initialize the Form 4 XML parser", error);
        }
    }

    private static List<Purchase> invalid(boolean requireDocument, Exception cause) {
        if (requireDocument) {
            throw new IllegalArgumentException("Invalid Form 4 document", cause);
        }
        return List.of();
    }

    private static Element child(Element parent, String name) {
        if (parent != null) {
            for (Node node = parent.getFirstChild(); node != null; node = node.getNextSibling()) {
                if (node instanceof Element element && name.equals(element.getTagName())) {
                    return element;
                }
            }
        }
        return null;
    }

    private static List<Element> children(Element parent, String name) {
        var elements = new ArrayList<Element>();
        if (parent != null) {
            for (Node node = parent.getFirstChild(); node != null; node = node.getNextSibling()) {
                if (node instanceof Element element && name.equals(element.getTagName())) {
                    elements.add(element);
                }
            }
        }
        return elements;
    }

    private static boolean hasFields(Element element) {
        if (element != null) {
            for (Node node = element.getFirstChild(); node != null; node = node.getNextSibling()) {
                if (node instanceof Element) {
                    return true;
                }
            }
        }
        return false;
    }

    private static String text(Element element, String... path) {
        for (String name : path) {
            element = child(element, name);
        }
        if (element == null) {
            return "";
        }
        var value = child(element, "value");
        if (value != null) {
            return text(value);
        }
        var content = new StringBuilder();
        for (Node node = element.getFirstChild(); node != null; node = node.getNextSibling()) {
            if (node.getNodeType() == Node.TEXT_NODE || node.getNodeType() == Node.CDATA_SECTION_NODE) {
                content.append(node.getNodeValue());
            }
        }
        return content.toString().strip();
    }

    private static boolean flag(Element element, String name) {
        return TRUE_VALUES.contains(text(element, name).toLowerCase(Locale.ROOT));
    }

    private static String upper(String value) {
        return value.toUpperCase(Locale.ROOT);
    }

    private static double number(Element element, String... path) {
        String raw = text(element, path).replace(",", "");
        if (!DECIMAL.matcher(raw).matches()) {
            return 0;
        }
        double value = Double.parseDouble(raw);
        return Double.isFinite(value) ? value : 0;
    }

    private static double round(double value) {
        double floor = Math.floor(value);
        return value - floor >= 0.5 ? floor + 1 : floor;
    }

    private static String role(boolean officer, String title, boolean director, boolean tenPercent) {
        var roles = new ArrayList<String>();
        if (officer) {
            roles.add(title.isEmpty() ? "Officer" : title);
        }
        if (director) {
            roles.add("Director");
        }
        if (tenPercent) {
            roles.add("10%+ shareholder");
        }
        return roles.isEmpty() ? "Insider" : String.join(", ", roles);
    }
}
