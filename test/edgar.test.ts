import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { SecClient, parseAtom } from "../src/edgar/client.ts";
import { createLogger } from "../src/logger.ts";
import type { FetchLike } from "../src/http.ts";

const FORM4 = readFileSync(new URL("./fixtures/purchase.xml", import.meta.url), "utf8");

function atomEntry(input: {
  accession: string;
  form?: string;
  filed?: string;
  cik?: string;
  updated?: string;
}): string {
  const cik = input.cik ?? "123456";
  const filed = input.filed ?? "2026-11-30";
  const href = `https://www.sec.gov/Archives/edgar/data/${cik}/${input.accession.replace(/-/g, "")}/${input.accession}-index.htm`;
  const summary = input.filed
    ? ` &lt;b&gt;Filed:&lt;/b&gt; ${filed} &lt;b&gt;AccNo:&lt;/b&gt; ${input.accession}`
    : "";
  return [
    "<entry>",
    `<title>${input.form ?? "4"} - Test Corp (${cik})</title>`,
    `<link rel="alternate" type="text/html" href="${href}"/>`,
    `<summary type="html">${summary}</summary>`,
    `<updated>${input.updated ?? filed}T15:00:00-05:00</updated>`,
    `<category scheme="https://www.sec.gov/" label="form type" term="${input.form ?? "4"}"/>`,
    `<id>urn:tag:sec.gov,2008:accession-number=${input.accession}</id>`,
    "</entry>",
  ].join("");
}

function atomFeed(entries: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><feed>${entries.join("")}</feed>`;
}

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
  let requests = 0;
  const fetchImpl: FetchLike = async () => {
    requests += 1;
    return new Response(
      "<html><title>SEC.gov | Your Request Originates from an Undeclared Automated Tool</title></html>",
      { status: 403, headers: { "content-type": "text/html" } },
    );
  };
  await assert.rejects(
    () => client(fetchImpl).dailyIndex(new Date("2026-11-23T00:00:00.000Z")),
    /SEC_USER_AGENT/,
  );
  assert.equal(requests, 1);
});

test("a successful HTTP response with no daily-index header cannot represent an empty filing day", async () => {
  const sec = client(async () => new Response("<html>Temporarily unavailable</html>"));
  await assert.rejects(sec.dailyIndex(new Date("2026-11-23T00:00:00Z")), /Unrecognized EDGAR daily index/);
});

test("Retry-After pauses other workers sharing the SEC client", async () => {
  const requests: number[] = [];
  const sec = client(async () => {
    requests.push(performance.now());
    return requests.length === 1
      ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
      : new Response(FORM4);
  });
  const filing = { cik: "123456", filed: "2026-11-23" };
  let retries = 0;
  const results = await Promise.all([
    sec.downloadFiling({ ...filing, accession: "0001" }, { onRetry: () => { retries += 1; } }),
    sec.downloadFiling({ ...filing, accession: "0002" }),
  ]);
  assert.equal(results.flat().length, 2);
  assert.equal(retries, 1);
  assert.equal(requests.length, 3);
  const [initial, afterCooldown, next] = requests;
  assert.ok(initial !== undefined && afterCooldown !== undefined && next !== undefined);
  assert.ok(afterCooldown - initial >= 980, "other workers wait for Retry-After");
  assert.ok(next - afterCooldown >= 110, "cooldown does not release a burst");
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

test("parseAtom reads the filing date from the HTML-escaped summary", () => {
  const filings = parseAtom(
    atomFeed([
      atomEntry({ accession: "0001-26-000001", filed: "2026-11-30" }),
      atomEntry({ accession: "0002-26-000002", filed: "2026-11-29" }),
    ]),
  );
  assert.equal(filings.length, 2);
  assert.deepEqual(
    filings.map((filing) => filing.filed),
    ["2026-11-30", "2026-11-29"],
  );
});

test("parseAtom falls back to the updated timestamp when the summary has no Filed line", () => {
  const filings = parseAtom(
    atomFeed([
      atomEntry({
        accession: "0003-26-000003",
        filed: "",
        updated: "2026-11-28T09:15:00-05:00",
      }),
    ]),
  );
  assert.equal(filings[0]?.filed, "2026-11-28");
});

test("pollLatest paginates a full raw page before deduplicating repeated accessions", async () => {
  // A full 100-entry page whose unique accessions are fewer than 100: the
  // feed repeats some filings. The old dedupe-before-length-check bug stopped
  // after this page and never requested start=100.
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    atomEntry({
      accession: `0001-26-${String((index % 60) + 1).padStart(6, "0")}`,
      form: index < 2 ? "4" : "424B2",
      filed: "2026-11-30",
    }),
  );
  const secondPage = [
    atomEntry({ accession: "0002-26-000001", form: "4", filed: "2026-11-30" }),
    atomEntry({ accession: "0002-26-000002", form: "424B2", filed: "2026-11-30" }),
  ];

  const atomRequests: string[] = [];
  const documentRequests: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    if (url.includes("browse-edgar")) {
      atomRequests.push(url);
      const start = new URL(url).searchParams.get("start");
      return new Response(atomFeed(start === "100" ? secondPage : firstPage), { status: 200 });
    }
    documentRequests.push(url);
    return new Response(FORM4, { status: 200 });
  };

  const purchases = await client(fetchImpl).pollLatest(10, 10);
  assert.equal(atomRequests.length, 2, "the second page must be requested");
  assert.ok(atomRequests[1]?.includes("start=100"));
  // Two unique Form 4 accessions on page 0 (repeated later) plus one on page 1.
  assert.equal(documentRequests.length, 3);
  assert.equal(purchases.length, 3);
});
