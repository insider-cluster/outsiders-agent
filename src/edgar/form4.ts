/**
 * SEC Form 4 XML parser.
 *
 * Mirrors the ingestion rules already validated in the reference ingestor:
 * only non-derivative open-market purchases (P) and sales (S) of common stock
 * are kept, option grants and other codes are ignored, multiple reporting
 * owners are collapsed into one record with a (+N) suffix, and the value is
 * shares times price. Derivative tables are never read.
 */

import { XMLParser } from "fast-xml-parser";

import type { Purchase } from "../rules/types.ts";

type XmlRecord = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: true,
  trimValues: true,
  parseTagValue: false,
  isArray: (name) => name === "reportingOwner" || name === "nonDerivativeTransaction",
});

function asRecord(value: unknown): XmlRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as XmlRecord;
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const record = asRecord(value);
  if (!record) return "";
  if (record.value !== undefined) return textOf(record.value);
  if (record["#text"] !== undefined) return textOf(record["#text"]);
  return "";
}

function atPath(root: XmlRecord, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const key of path) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return current;
}

function pathText(root: XmlRecord, path: readonly string[]): string {
  return textOf(atPath(root, path));
}

function pathNumber(root: XmlRecord, path: readonly string[]): number {
  const raw = pathText(root, path).replace(/,/g, "");
  if (raw === "") return 0;
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

function booleanText(value: string): boolean {
  return ["1", "true", "yes"].includes(value.toLowerCase());
}

function stakeChangePct(shares: number, sharesAfter: number, acquiredDisposed: string): number | null {
  if (acquiredDisposed === "D") {
    const before = sharesAfter + shares;
    if (before <= 0) return null;
    return Math.round((-shares / before) * 1000) / 10;
  }
  const before = sharesAfter - shares;
  if (before <= 0) return null;
  return Math.round((shares / before) * 1000) / 10;
}

function roleFor(input: {
  isOfficer: boolean;
  officerTitle: string;
  isDirector: boolean;
  isTenPercent: boolean;
}): string {
  const parts: string[] = [];
  if (input.isOfficer && input.officerTitle) parts.push(input.officerTitle);
  else if (input.isOfficer) parts.push("Officer");
  if (input.isDirector) parts.push("Director");
  if (input.isTenPercent) parts.push("10%+ shareholder");
  return parts.join(", ") || "Insider";
}

export interface ParseForm4Options {
  accession?: string;
  filed?: string;
  market?: string;
  requireDocument?: boolean;
}

/**
 * Parse a full EDGAR submission (SGML wrapper included) or a bare Form 4 XML
 * document. Malformed documents return an empty array instead of throwing.
 */
export function parseForm4(text: string, options: ParseForm4Options = {}): Purchase[] {
  function invalid(): Purchase[] {
    if (options.requireDocument) throw new Error("Invalid Form 4 document");
    return [];
  }

  const wrapped = /<XML>([\s\S]*?)<\/XML>/i.exec(text);
  const xml = (wrapped?.[1] ?? text).trim();
  if (!xml) return invalid();

  let parsed: unknown;
  try {
    parsed = parser.parse(xml, options.requireDocument === true);
  } catch {
    return invalid();
  }

  const parsedRecord = asRecord(parsed);
  const document = asRecord(parsedRecord?.ownershipDocument ?? parsedRecord);
  if (!document) return invalid();

  const issuer = asRecord(document.issuer);
  if (!issuer) return invalid();
  const issuerCik = pathText(issuer, ["issuerCik"]);
  const issuerName = pathText(issuer, ["issuerName"]);
  const rawTicker = pathText(issuer, ["issuerTradingSymbol"]).toUpperCase();
  const ticker = rawTicker === "NONE" ? "" : rawTicker;

  const owners = asArray(document.reportingOwner)
    .map((owner) => asRecord(owner))
    .filter((owner): owner is XmlRecord => owner !== null);
  const owner = owners[0];
  if (!owner) return invalid();
  const relationship = asRecord(owner.reportingOwnerRelationship);
  const ownerNameBase = pathText(owner, ["reportingOwnerId", "rptOwnerName"]);
  const ownerName =
    owners.length > 1 ? `${ownerNameBase} (+${owners.length - 1})` : ownerNameBase;

  const isDirector = booleanText(pathText(relationship ?? {}, ["isDirector"]));
  const isOfficer = booleanText(pathText(relationship ?? {}, ["isOfficer"]));
  const officerTitle = pathText(relationship ?? {}, ["officerTitle"]);
  const isTenPercent = booleanText(pathText(relationship ?? {}, ["isTenPercentOwner"]));
  const role = roleFor({ isOfficer, officerTitle, isDirector, isTenPercent });

  const planFlag = booleanText(pathText(document, ["aff10b5One"]));
  const planFootnote = /10b5-1/i.test(xml);
  const plan10b5_1 = planFlag || planFootnote;

  const table = asRecord(document.nonDerivativeTable);
  if (!table) return [];
  const transactions = asArray(table.nonDerivativeTransaction)
    .map((transaction) => asRecord(transaction))
    .filter((transaction): transaction is XmlRecord => transaction !== null);

  const purchases: Purchase[] = [];
  for (const transaction of transactions) {
    const code = pathText(transaction, ["transactionCoding", "transactionCode"]).toUpperCase();
    if (code !== "P" && code !== "S") continue;

    const tradeDate = pathText(transaction, ["transactionDate"]);
    const shares = pathNumber(transaction, ["transactionAmounts", "transactionShares"]);
    const price = pathNumber(transaction, ["transactionAmounts", "transactionPricePerShare"]);
    const acquiredDisposed = pathText(transaction, [
      "transactionAmounts",
      "transactionAcquiredDisposedCode",
    ]).toUpperCase();
    const sharesAfter = pathNumber(transaction, [
      "postTransactionAmounts",
      "sharesOwnedFollowingTransaction",
    ]);
    const value = Math.round(shares * price * 100) / 100;
    const ownershipType = pathText(transaction, ["ownershipNature", "directOrIndirectOwnership"])
      .toUpperCase();

    purchases.push({
      accession: options.accession ?? "",
      filed: options.filed ?? "",
      issuerCik,
      issuerName,
      ticker,
      ownerCik: pathText(owner, ["reportingOwnerId", "rptOwnerCik"]),
      ownerName,
      role,
      officerTitle,
      isDirector,
      isOfficer,
      isTenPercent,
      tradeDate,
      code,
      shares,
      price,
      acquiredDisposed,
      sharesAfter,
      ...(ownershipType === "D" || ownershipType === "I" ? {
        ownership: {
          type: ownershipType,
          nature: pathText(transaction, ["ownershipNature", "natureOfOwnership"]),
          security: pathText(transaction, ["securityTitle"]),
        },
      } : {}),
      plan10b5_1,
      market: options.market ?? "US",
      value,
      stakeChangePct: stakeChangePct(shares, sharesAfter, acquiredDisposed),
    });
  }
  return purchases;
}

export function isPurchaseRecord(purchase: Purchase): boolean {
  return purchase.code === "P";
}
