import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseForm4 } from "../src/edgar/form4.ts";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

test("parseForm4 keeps open market purchases and ignores other codes", () => {
  const rows = parseForm4(fixture("purchase.xml"), {
    accession: "0001-26-000001",
    filed: "2026-11-20",
  });

  assert.equal(rows.length, 1);
  const purchase = rows[0];
  assert.ok(purchase);
  assert.equal(purchase.ticker, "ACMR");
  assert.equal(purchase.issuerCik, "0001234567");
  assert.equal(purchase.issuerName, "Acme Corporation");
  assert.equal(purchase.ownerName, "Jane Q. Doe");
  assert.equal(purchase.code, "P");
  assert.equal(purchase.value, 25_500);
  assert.equal(purchase.shares, 1_000);
  assert.equal(purchase.price, 25.5);
  assert.equal(purchase.sharesAfter, 51_000);
  assert.equal(purchase.stakeChangePct, 2);
  assert.equal(purchase.role, "Chief Executive Officer, Consigliere");
  assert.equal(purchase.isDirector, true);
  assert.equal(purchase.isOfficer, true);
  assert.equal(purchase.isTenPercent, false);
  assert.equal(purchase.plan10b5_1, false);
  assert.equal(purchase.market, "US");
  assert.equal(purchase.accession, "0001-26-000001");
  assert.equal(purchase.filed, "2026-11-20");
});

test("parseForm4 keeps sales with the right sign on the stake change", () => {
  const rows = parseForm4(fixture("sale.xml"), {
    accession: "0001-26-000002",
    filed: "2026-11-20",
  });

  assert.equal(rows.length, 1);
  const sale = rows[0];
  assert.ok(sale);
  assert.equal(sale.code, "S");
  assert.equal(sale.value, 20_000);
  assert.equal(sale.acquiredDisposed, "D");
  assert.equal(sale.stakeChangePct, -1);
  assert.equal(sale.role, "Consigliere");
});

test("parseForm4 collapses multiple signers into one record", () => {
  const rows = parseForm4(fixture("multi-signer.xml"), {
    accession: "0001-26-000003",
    filed: "2026-11-20",
  });

  assert.equal(rows.length, 1);
  const purchase = rows[0];
  assert.ok(purchase);
  assert.equal(purchase.ownerName, "Jane Q. Doe (+1)");
  assert.equal(purchase.ownerCik, "0007654321");
  assert.equal(purchase.role, "Chief Executive Officer, Consigliere");
  assert.equal(purchase.value, 10_000);
});

test("parseForm4 ignores option grants and derivative transactions", () => {
  const rows = parseForm4(fixture("option-grant.xml"), {
    accession: "0001-26-000004",
    filed: "2026-11-20",
  });
  assert.deepEqual(rows, []);
});

test("parseForm4 extracts the XML block from an EDGAR submission", () => {
  const wrapped = [
    "<SEC-DOCUMENT>",
    "0001-26-000001.txt : 20261120",
    "<XML>",
    fixture("purchase.xml").trim(),
    "</XML>",
    "</SEC-DOCUMENT>",
  ].join("\n");

  const rows = parseForm4(wrapped, { accession: "0001-26-000001", filed: "2026-11-20" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.ticker, "ACMR");
});

test("parseForm4 returns an empty list for malformed documents", () => {
  assert.deepEqual(parseForm4("not a form 4"), []);
  assert.deepEqual(parseForm4("<ownershipDocument><issuer></issuer></ownershipDocument>"), []);
  assert.deepEqual(parseForm4(""), []);
});
