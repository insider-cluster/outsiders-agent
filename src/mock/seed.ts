/**
 * Deterministic demo data for MOCK_MODE.
 *
 * Two scenarios exercise both rule branches without network access:
 * - a three-insider cluster in ACMR, which becomes a high priority cluster;
 * - a single 1.2M purchase by a CFO in NOVA, which becomes a medium priority
 *   single trade.
 *
 * The data is explicitly fictional. It is inserted into SQLite and then goes
 * through the real agent pipeline, including formatting and mock delivery.
 */

import type { AgentDb } from "../db-interface.ts";
import type { Logger } from "../logger.ts";
import type { AgentLoop, RunSummary } from "../agent/loop.ts";
import type { Purchase, SignalEvent } from "../rules/types.ts";
import { addDays, stakeChangeFromShares } from "../rules/cluster.ts";

export interface DemoDataset {
  all: Purchase[];
  latestCluster: Purchase;
  single: Purchase;
}

interface DemoInput {
  accession: string;
  filed: string;
  issuerCik: string;
  issuerName: string;
  ticker: string;
  ownerCik: string;
  ownerName: string;
  role: string;
  officerTitle: string;
  isDirector?: boolean;
  isOfficer?: boolean;
  isTenPercent?: boolean;
  tradeDate: string;
  shares: number;
  price: number;
  sharesAfter: number;
}

function demoPurchase(input: DemoInput): Purchase {
  return {
    accession: input.accession,
    filed: input.filed,
    issuerCik: input.issuerCik,
    issuerName: input.issuerName,
    ticker: input.ticker,
    ownerCik: input.ownerCik,
    ownerName: input.ownerName,
    role: input.role,
    officerTitle: input.officerTitle,
    isDirector: input.isDirector ?? false,
    isOfficer: input.isOfficer ?? true,
    isTenPercent: input.isTenPercent ?? false,
    tradeDate: input.tradeDate,
    code: "P",
    shares: input.shares,
    price: input.price,
    acquiredDisposed: "A",
    sharesAfter: input.sharesAfter,
    plan10b5_1: false,
    market: "US",
    value: Math.round(input.shares * input.price * 100) / 100,
    stakeChangePct: stakeChangeFromShares(input.shares, input.sharesAfter),
  };
}

export function demoDataset(now = new Date()): DemoDataset {
  const today = now.toISOString().slice(0, 10);
  const cluster = [
    demoPurchase({
      accession: "0001-26-000001",
      filed: addDays(today, -4),
      issuerCik: "0001234567",
      issuerName: "Acme Robotics Corp.",
      ticker: "ACMR",
      ownerCik: "0007654321",
      ownerName: "Jane Q. Doe",
      role: "Chief Executive Officer, Consigliere",
      officerTitle: "Chief Executive Officer",
      isDirector: true,
      tradeDate: addDays(today, -4),
      shares: 3_000,
      price: 100,
      sharesAfter: 60_000,
    }),
    demoPurchase({
      accession: "0001-26-000002",
      filed: addDays(today, -3),
      issuerCik: "0001234567",
      issuerName: "Acme Robotics Corp.",
      ticker: "ACMR",
      ownerCik: "0007654322",
      ownerName: "Marco Rossi",
      role: "Consigliere",
      officerTitle: "",
      isDirector: true,
      isOfficer: false,
      tradeDate: addDays(today, -3),
      shares: 2_800,
      price: 100,
      sharesAfter: 40_000,
    }),
    demoPurchase({
      accession: "0001-26-000003",
      filed: addDays(today, -2),
      issuerCik: "0001234567",
      issuerName: "Acme Robotics Corp.",
      ticker: "ACMR",
      ownerCik: "0007654323",
      ownerName: "Lin Chen",
      role: "Chief Financial Officer",
      officerTitle: "Chief Financial Officer",
      tradeDate: addDays(today, -2),
      shares: 3_200,
      price: 100,
      sharesAfter: 50_000,
    }),
  ];
  const single = demoPurchase({
    accession: "0001-26-000004",
    filed: addDays(today, -1),
    issuerCik: "0009876543",
    issuerName: "Nova Grid Systems Inc.",
    ticker: "NOVA",
    ownerCik: "0007654330",
    ownerName: "Paolo Bianchi",
    role: "Chief Financial Officer",
    officerTitle: "Chief Financial Officer",
    tradeDate: addDays(today, -1),
    shares: 12_000,
    price: 100,
    sharesAfter: 100_000,
  });

  const latestCluster = cluster[2];
  if (!latestCluster) throw new Error("demo cluster is empty");
  return { all: [...cluster, single], latestCluster, single };
}

export interface SeedOptions {
  db: AgentDb;
  loop: AgentLoop;
  logger: Logger;
  now?: Date;
}

export interface SeedResult {
  summary: RunSummary;
  signals: SignalEvent[];
}

/**
 * Insert the fictional purchases, then process only the latest cluster filing
 * and the single trade. The earlier cluster rows stay as history, so the demo
 * produces exactly two signals instead of one per insider.
 */
export async function seedDemo(options: SeedOptions): Promise<SeedResult> {
  const { db, loop, logger } = options;
  const dataset = demoDataset(options.now ?? new Date());
  await db.insertPurchases(dataset.all);
  const summary = await loop.processPurchases([dataset.latestCluster, dataset.single], {
    synthetic: true,
  });
  await db.markSeenFilings(
    dataset.all.map((purchase) => ({
      accession: purchase.accession,
      formType: "4",
      filed: purchase.filed,
    })),
  );
  const signals = await db.listSignals(10);
  logger.info("demo data ready", {
    signals: signals.length,
    new_signals: summary.newSignals,
    delivered: summary.delivered,
  });
  return { summary, signals };
}
