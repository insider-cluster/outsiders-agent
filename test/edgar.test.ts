import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { SecClient } from "../src/edgar/client.ts";
import { createLogger } from "../src/logger.ts";
import type { FetchLike } from "../src/http.ts";

const FORM4 = readFileSync(new URL("./fixtures/purchase.xml", import.meta.url), "utf8");

function client(fetchImpl: FetchLike, concurrency = 4) {
  return new SecClient({
    userAgent: "Outsiders Test test@example.com",
    fetchImpl,
    concurrency,
    logger: createLogger("error"),
    timeoutMs: 2_000,
  });
}

function indexText(rows: Array<{ accession: string; cik?: string }>): string {
  const lines = rows.map(
    (row) =>
      `4  Acme Corp  ${row.cik ?? "123456"}  20261123  edgar/data/${row.cik ?? "123456"}/${row.accession}.txt`,
  );
  return [
    "Description:           Daily Index of EDGAR Dissemination Feed",
    "Last Data Received:    Nov 23, 2026",
    "-----",
    ...lines,
  ].join("\n");
}

test("a 403 AccessDenied on a missing daily index is an empty day, not a User-Agent error", async () => {
  const fetchImpl: FetchLike = async () =>
    new Response(
      '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code></Error>',
      { status: 403, headers: { "content-type": "application/xml" } },
    );
  const days = await client(fetchImpl).dailyIndex(new Date("2026-11-29T00:00:00.000Z"));
  assert.deepEqual(days, []);
});

test("the SEC automated-tool 403 still surfaces the User-Agent diagnostic", async () => {
  const fetchImpl: FetchLike = async () =>
    new Response(
      "<html><title>SEC.gov | Your Request Originates from an Undeclared Automated Tool</title></html>",
      { status: 403, headers: { "content-type": "text/html" } },
    );
  await assert.rejects(
    () => client(fetchImpl).dailyIndex(new Date("2026-11-23T00:00:00.000Z")),
    /SEC_USER_AGENT/,
  );
});

test("captureDay fetches all Form 4 documents concurrently and keeps index order", async () => {
  const rows = [
    { accession: "0001" },
    { accession: "0002" },
    { accession: "0003" },
    { accession: "0004" },
  ];
  const requested: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith(".idx")) {
      return new Response(indexText(rows), { status: 200 });
    }
    return new Response(FORM4, { status: 200 });
  };
  const day = await client(fetchImpl).captureDay(new Date("2026-11-23T00:00:00.000Z"), 10);
  assert.equal(day.indexRows, 4);
  assert.equal(day.form4Filings, 4);
  assert.equal(day.documents, 4);
  assert.equal(day.documentErrors, 0);
  assert.equal(day.purchases.length, 4);
  assert.deepEqual(
    day.filings.map((filing) => filing.accession),
    ["0001", "0002", "0003", "0004"],
  );
  assert.equal(requested.filter((url) => url.endsWith(".idx")).length, 1);
  assert.equal(requested.filter((url) => url.endsWith(".txt")).length, 4);
});

test("captureDay applies the per-day document limit", async () => {
  const rows = [
    { accession: "0001" },
    { accession: "0002" },
    { accession: "0003" },
  ];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    if (url.endsWith(".idx")) return new Response(indexText(rows), { status: 200 });
    return new Response(FORM4, { status: 200 });
  };
  const day = await client(fetchImpl).captureDay(new Date("2026-11-23T00:00:00.000Z"), 2);
  assert.equal(day.form4Filings, 3);
  assert.equal(day.documents, 2);
  assert.equal(day.purchases.length, 2);
});
