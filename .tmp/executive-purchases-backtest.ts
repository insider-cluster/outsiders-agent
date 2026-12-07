import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stakeChangeFromShares } from "../src/rules/cluster.ts";
import { DEFAULT_RULESET } from "../src/rules/registry.ts";
import type { Purchase, SignalEvent } from "../src/rules/types.ts";
import {
  blockBootstrap, evaluate, firstAfter, readGzip, replay, snapshotPrices, summarize,
  symbolOf, validDate, writeGzip, type Engine, type PriceSnapshot, type Trade,
} from "./ruleset-backtest.ts";

const directory = fileURLToPath(new URL(".", import.meta.url));
const filingPath = join(directory, "executive-purchases-filings.json.gz");
const pricePath = join(directory, "executive-purchases-prices.json.gz");
const resultsPath = join(directory, "executive-purchases-results.json");
const CANDIDATE = "2026-12-07-executive-purchases";
const FIRST = "2024-01-01";
const LAST = "2025-12-31";
const AS_OF = "2026-04-01";
const HORIZON = 40;
const COST = 0.005;
const archives = [2023, 2024, 2025].flatMap((year) => [1, 2, 3, 4].map((q) => `${year}q${q}`));
const archivePath = (stamp: string) => join(directory, `executive-sec-${stamp}.zip`);
const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

type Row = Record<string, string>;

async function download(stamp: string) {
  const agent = process.env.SEC_USER_AGENT;
  if (!agent?.includes("@")) throw new Error("SEC_USER_AGENT must identify a contact");
  const path = archivePath(stamp);
  const response = await fetch(
    `https://www.sec.gov/files/structureddata/data/insider-transactions-data-sets/${stamp}_form345.zip`,
    { headers: { "User-Agent": agent }, signal: AbortSignal.timeout(90_000) },
  );
  if (response.status !== 200 || !response.body) throw new Error(`${stamp}: SEC HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body as ReadableStream), createWriteStream(`${path}.part`));
  await rename(`${path}.part`, path);
}

async function visitTable(zip: string, table: string, visit: (row: Row) => void) {
  const child = spawn("unzip", ["-p", zip, `${table}.tsv`], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "close");
  let header: string[] | undefined;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) {
    const fields = line.split("\t");
    if (!header) {
      header = fields;
    } else if (fields.length === header.length) {
      visit(Object.fromEntries(header.map((column, i) => [column, fields[i]!])));
    } else {
      child.kill();
      await exited;
      throw new Error(`${zip} ${table}: unexpected column count`);
    }
  }
  if ((await exited)[0] !== 0 || !header) throw new Error(`Could not read ${zip} ${table}`);
}

const monthNames = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
function isoDate(value: string): string {
  const [day, month, year] = value.split("-");
  const index = monthNames.indexOf(month ?? "");
  return index < 0 ? "" : `${year}-${String(index + 1).padStart(2, "0")}-${day?.padStart(2, "0")}`;
}

function purchaseKey(purchase: Purchase): string {
  // Match the stored purchase identity, independent of the storage module's path.
  const key = [purchase.accession, purchase.ownerCik, purchase.tradeDate, purchase.code, purchase.shares,
    purchase.price, purchase.sharesAfter].join("|");
  return createHash("sha1").update(key, "utf8").digest("hex").slice(0, 32);
}

interface FilingSnapshot {
  archives: Record<string, string>;
  lineCounts: Record<string, number>;
  purchases: Purchase[];
}

async function normalizeFilings(): Promise<FilingSnapshot> {
  const records = new Map<string, Purchase>();
  const digests: Record<string, string> = {};
  const lineCounts = { purchaseLines: 0, excludedInvalidDate: 0, excludedMultipleOwners: 0, excludedMissingOwner: 0 };
  for (const stamp of archives) {
    const zip = archivePath(stamp);
    digests[stamp] = await sha256(zip);
    const lines: Row[] = [];
    await visitTable(zip, "NONDERIV_TRANS", (row) => {
      if (row.TRANS_CODE === "P") lines.push(row);
    });
    const targets = new Set(lines.map((row) => row.ACCESSION_NUMBER));
    const forms = new Map<string, Row>();
    const owners = new Map<string, Row | null>();
    const plan = new Set<string>();
    await visitTable(zip, "SUBMISSION", (row) => {
      if (targets.has(row.ACCESSION_NUMBER) && ["4", "4/A"].includes(row.DOCUMENT_TYPE!)) {
        forms.set(row.ACCESSION_NUMBER!, row);
      }
    });
    await visitTable(zip, "REPORTINGOWNER", (row) => {
      const accession = row.ACCESSION_NUMBER!;
      if (!forms.has(accession)) return;
      owners.set(accession, owners.has(accession) ? null : row);
    });
    await visitTable(zip, "FOOTNOTES", (row) => {
      const accession = row.ACCESSION_NUMBER!;
      if (forms.has(accession) && /10b5-1/i.test(row.FOOTNOTE_TXT!)) plan.add(accession);
    });
    for (const line of lines) {
      const accession = line.ACCESSION_NUMBER!;
      const form = forms.get(accession);
      if (!form) continue;
      const filed = isoDate(form.FILING_DATE!);
      const tradeDate = isoDate(line.TRANS_DATE!);
      if (filed > LAST) continue;
      lineCounts.purchaseLines += 1;
      if (!validDate(filed) || !validDate(tradeDate) || tradeDate > filed) {
        lineCounts.excludedInvalidDate += 1;
        continue;
      }
      const owner = owners.get(accession);
      if (!owner) {
        if (owner === null) lineCounts.excludedMultipleOwners += 1;
        else lineCounts.excludedMissingOwner += 1;
        continue;
      }
      const roles = owner.RPTOWNER_RELATIONSHIP!.split(",");
      const isDirector = roles.includes("Director");
      const isOfficer = roles.includes("Officer");
      const isTenPercent = roles.includes("TenPercentOwner");
      const officerTitle = owner.RPTOWNER_TITLE!.trim();
      const role = [isOfficer ? officerTitle || "Officer" : "", isDirector ? "Director" : "",
        isTenPercent ? "10%+ shareholder" : ""].filter(Boolean).join(", ") || "Insider";
      const shares = Number(line.TRANS_SHARES) || 0;
      const price = Number(line.TRANS_PRICEPERSHARE) || 0;
      const sharesAfter = Number(line.SHRS_OWND_FOLWNG_TRANS) || 0;
      const acquiredDisposed = line.TRANS_ACQUIRED_DISP_CD!;
      const type = line.DIRECT_INDIRECT_OWNERSHIP;
      const issuerCik = form.ISSUERCIK!.trim();
      if (!issuerCik) continue;
      const purchase: Purchase = {
        accession, filed, issuerCik, issuerName: form.ISSUERNAME!.trim(),
        ticker: form.ISSUERTRADINGSYMBOL!.trim().toUpperCase(),
        ownerCik: owner.RPTOWNERCIK!.trim(), ownerName: owner.RPTOWNERNAME!.trim(),
        officerTitle, role, isDirector, isOfficer, isTenPercent, tradeDate, code: "P",
        shares, price, sharesAfter, acquiredDisposed,
        ...(type === "I" || type === "D" ? { ownership: {
          type, nature: line.NATURE_OF_OWNERSHIP!.trim(), security: line.SECURITY_TITLE!.trim(),
        } } : {}),
        plan10b5_1: /^(?:1|true|yes)$/i.test(form.AFF10B5ONE!) || plan.has(accession) || /10b5-1/i.test(form.REMARKS!),
        market: "US",
        value: Math.round(shares * price * 100) / 100,
        stakeChangePct: acquiredDisposed === "D"
          ? (sharesAfter + shares > 0 ? Math.round(-shares / (sharesAfter + shares) * 1000) / 10 : null)
          : stakeChangeFromShares(shares, sharesAfter),
      };
      const key = purchaseKey(purchase);
      if (!records.has(key)) records.set(key, purchase);
    }
  }
  const purchases = [...records.entries()].sort(([aId, a], [bId, b]) =>
    a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession) ||
    a.tradeDate.localeCompare(b.tradeDate) || aId.localeCompare(bId)).map(([, row]) => row);
  const snapshot = { archives: digests, lineCounts, purchases };
  await writeGzip(filingPath, snapshot);
  return snapshot;
}

export async function historicalEvents(purchases: Purchase[]): Promise<{ candidate: SignalEvent[]; baseline: SignalEvent[] }> {
  const scratch = await mkdtemp(join(directory, "executive-engine-"));
  try {
    await cp(fileURLToPath(new URL("../src/rules/", import.meta.url)), scratch, { recursive: true });
    const clusterPath = join(scratch, "cluster.ts");
    const original = await readFile(clusterPath, "utf8");
    const hook = "const single = ruleset.qualitySingleTrade({";
    if (original.split(hook).length !== 2) throw new Error("Cannot locate engine single-trade hook");
    const mirrorScan = `  const directReports = [...reported, ...batchReports]
    .filter((report) => report.ownership?.type === "D");
  const isMirror = (report: Purchase): boolean =>
    report.ownership?.type === "I" && directReports.some((direct) => isIndirectReportOf(report, direct));`;
    if (original.split(mirrorScan).length !== 2) throw new Error("Cannot locate engine mirror scan");
    // The engine requires equal trade dates for a mirror. Indexing by date
    // avoids billions of impossible comparisons for unusually active issuers.
    const indexedMirrors = `  const directReportsByDate = new Map<string, Purchase[]>();
  for (const report of [...reported, ...batchReports]) {
    if (report.ownership?.type !== "D") continue;
    const reports = directReportsByDate.get(report.tradeDate) ?? [];
    reports.push(report);
    directReportsByDate.set(report.tradeDate, reports);
  }
  const isMirror = (report: Purchase): boolean =>
    report.ownership?.type === "I" &&
    (directReportsByDate.get(report.tradeDate) ?? []).some((direct) => isIndirectReportOf(report, direct));`;
    await writeFile(clusterPath, original.replace(hook, `${hook}\n    purchase,`).replace(mirrorScan, indexedMirrors));
    const source = await readFile(join(directory, "executive-purchases.ts"), "utf8");
    await writeFile(join(scratch, "rulesets", `${CANDIDATE}.ts`),
      source.replace("../src/rules/types.ts", "../types.ts"));
    const engine = await import(pathToFileURL(clusterPath).href) as Engine;
    return {
      candidate: replay(purchases, engine, CANDIDATE, FIRST),
      baseline: replay(purchases, engine, DEFAULT_RULESET, FIRST),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true }); // only this run's private temporary copy
  }
}

function statistics(trades: Trade[]) {
  return {
    ...summarize(trades),
    netExcess: trades.length ? trades.reduce((acc, trade) => acc + trade.excess - COST, 0) / trades.length : null,
    netHits: trades.filter((trade) => trade.excess > COST).length,
  };
}

if (import.meta.main) await runStudy();

async function runStudy() {
  const args = new Set(process.argv.slice(2));
  for (const arg of args) {
    if (!["--download-sec", "--normalize-filings", "--snapshot-prices"].includes(arg)) throw new Error(`Unknown option: ${arg}`);
  }
  if (args.has("--download-sec")) {
    for (const stamp of archives) await download(stamp);
  }
  const filings = args.has("--normalize-filings") ? await normalizeFilings() : await readGzip<FilingSnapshot>(filingPath);
  const { candidate, baseline } = await historicalEvents(filings.purchases);
  const symbols = [...new Set(["SPY", ...[...candidate, ...baseline].map((event) => symbolOf(event.ticker)).filter(Boolean)])].sort();
  console.error(`${filings.purchases.length} normalized purchase lines (including warmup), ${candidate.length} new-rule and ${baseline.length} default events, ${symbols.length} price symbols.`);
  const market = args.has("--snapshot-prices")
    ? await snapshotPrices(symbols, { path: pricePath, priceStart: FIRST, asOf: AS_OF })
    : await readGzip<PriceSnapshot>(pricePath);
  const spy = market.prices.SPY?.bars ?? [];
  if (spy[0]?.date !== "2024-01-02" || spy.at(-1)?.date !== AS_OF ||
    !spy[firstAfter(spy, LAST) + HORIZON] || symbols.some((symbol) => !market.prices[symbol])) {
    throw new Error("Price snapshot is incomplete");
  }
  const closes = new Map(Object.entries(market.prices).map(([symbol, { bars }]) =>
    [symbol, new Map(bars.map((bar) => [bar.date, bar.close]))]));
  const years = ["2024", "2025"];
  const performance = (events: SignalEvent[]) => {
    const result = evaluate(events, HORIZON, spy, market.prices, closes, false, "");
    if (result.counts.test.immature) throw new Error("Replication cohort includes immature trades");
    return {
      tradeResults: result.test,
      counts: result.counts.test,
      years: Object.fromEntries(years.map((year) => {
        const signalCount = events.filter((event) => event.filing_date?.startsWith(year)).length;
        const trades = result.test.filter((trade) => trade.filed.startsWith(year));
        return [year, { ...statistics(trades), signalCount }];
      })),
      pooled: statistics(result.test),
    };
  };
  const { tradeResults: newTrades, ...newRule } = performance(candidate);
  const { tradeResults: oldTrades, ...defaultRule } = performance(baseline);
  const uncertainty = blockBootstrap(newTrades, oldTrades, 0, firstAfter(spy, LAST), HORIZON);
  const review = {
    horizon: HORIZON, cost: COST, filings: { ...filings.lineCounts, usable: filings.purchases.length,
      archives: filings.archives, sha256: await sha256(filingPath) },
    prices: { symbols: symbols.length, spySessions: spy.length, sha256: await sha256(pricePath) },
    newRule, defaultRule, uncertainty,
    passed: (newRule.pooled.netExcess ?? 0) > 0 && Object.values(newRule.years).every((year) => (year.excess ?? 0) > 0),
  };
  await writeFile(resultsPath, `${JSON.stringify(review, null, 2)}\n`);
  console.error(`Wrote ${resultsPath}`);
}
