import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import type { Purchase } from "../src/rules/types.ts";
import { openTestDb } from "./helpers.ts";

function purchase(overrides: Partial<Purchase> = {}): Purchase {
  const base: Purchase = {
    accession: "0001-26-000001",
    filed: "2026-11-20",
    issuerCik: "0009999999",
    issuerName: "Bounds Test Corporation",
    ticker: "BNDT",
    ownerCik: "0007654321",
    ownerName: "Jane Doe",
    role: "Director",
    officerTitle: "",
    isDirector: true,
    isOfficer: false,
    isTenPercent: false,
    tradeDate: "2026-11-19",
    code: "P",
    shares: 1_000,
    price: 100,
    acquiredDisposed: "A",
    sharesAfter: 51_000,
    plan10b5_1: false,
    market: "US",
    value: 100_000,
    stakeChangePct: null,
  };
  const merged = { ...base, ...overrides };
  if (overrides.value === undefined) {
    merged.value = Math.round(merged.shares * merged.price * 100) / 100;
  }
  return merged;
}

test("allPurchasesForIssuer honours trade-date and filed bounds", async () => {
  const db = await openTestDb();
  try {
    const cik = "0009999999";
    await db.insertPurchases([
      purchase({ accession: "acc-old", issuerCik: cik, tradeDate: "2020-01-01", filed: "2020-01-02", shares: 100 }),
      purchase({ accession: "acc-mid", issuerCik: cik, tradeDate: "2025-06-01", filed: "2025-06-02", shares: 200 }),
      purchase({ accession: "acc-new", issuerCik: cik, tradeDate: "2026-06-01", filed: "2026-06-02", shares: 300 }),
      purchase({ accession: "acc-future", issuerCik: cik, tradeDate: "2027-01-01", filed: "2027-01-02", shares: 400 }),
      purchase({ accession: "acc-other", issuerCik: "0008888888", tradeDate: "2026-06-01", filed: "2026-06-02", shares: 500 }),
    ]);

    const accessions = (rows: Purchase[]) => rows.map((row) => row.accession);
    assert.deepEqual(
      accessions(await db.allPurchasesForIssuer(cik)),
      ["acc-old", "acc-mid", "acc-new", "acc-future"],
    );
    assert.deepEqual(
      accessions(await db.allPurchasesForIssuer(cik, { tradeDateFrom: "2025-01-01", tradeDateTo: "2026-12-31" })),
      ["acc-mid", "acc-new"],
    );
    assert.deepEqual(
      accessions(await db.allPurchasesForIssuer(cik, {
        tradeDateFrom: "2025-01-01",
        tradeDateTo: "2026-12-31",
        filedOnOrBefore: "2025-12-31",
      })),
      ["acc-mid"],
    );

    // Detection fetch: cluster-window rows (any owner) union same-owner rows
    // inside the lookback; everything else for the issuer is excluded.
    const detCik = "0007777777";
    const otherOwner = { ownerCik: "0001111111", ownerName: "John Smith" };
    await db.insertPurchases([
      purchase({ accession: "acc-owner-prior", issuerCik: detCik, tradeDate: "2026-08-11", filed: "2026-08-12", shares: 100 }),
      purchase({ accession: "acc-owner-old", issuerCik: detCik, tradeDate: "2025-01-01", filed: "2025-01-02", shares: 200 }),
      purchase({ accession: "acc-window-other", issuerCik: detCik, tradeDate: "2026-11-18", filed: "2026-11-19", shares: 300, ...otherOwner }),
      purchase({ accession: "acc-other-outside", issuerCik: detCik, tradeDate: "2026-01-01", filed: "2026-01-02", shares: 400, ...otherOwner }),
      purchase({ accession: "acc-other-future", issuerCik: detCik, tradeDate: "2026-12-01", filed: "2026-12-02", shares: 500, ...otherOwner }),
    ]);
    assert.deepEqual(
      accessions(await db.allPurchasesForIssuer(detCik, {
        tradeDateFrom: "2025-11-18",
        tradeDateTo: "2026-11-19",
        clusterWindowFrom: "2026-11-14",
        ownerCik: "0007654321",
        ownerName: "Jane Doe",
      })),
      ["acc-owner-prior", "acc-window-other"],
    );
  } finally {
    await db.close();
  }
});

test("366-day history bound preserves the first-buy decision", async () => {
  for (const [label, priorTradeDate, priorFiled, expectFirstBuy] of [
    ["prior inside window", "2026-08-11", "2026-08-12", false],
    ["prior outside window", "2025-10-15", "2025-10-16", true],
  ] as const) {
    const db = await openTestDb();
    try {
      const config = loadConfig({ MOCK_MODE: "true", AGENT_ENABLED: "false" });
      const logger = createLogger("error");
      const connectors = createConnectors({ config, db, logger });
      const llm = createLlm(config, logger);
      const loop = new AgentLoop({ config, db, connectors, llm, logger, bus: new SignalBus() });

      await db.insertPurchases([purchase({
        accession: "acc-prior",
        tradeDate: priorTradeDate,
        filed: priorFiled,
        shares: 100,
      })]);
      const big = purchase({
        accession: "acc-big",
        tradeDate: "2026-11-19",
        filed: "2026-11-20",
        shares: 20_000,
        sharesAfter: 71_000,
      });
      await loop.processPurchases([big], { synthetic: true });

      const signals = await db.listSignals(10);
      assert.equal(signals.length, 1, label);
      assert.equal(
        (signals[0]?.reason_codes ?? []).includes("first_buy_12m"),
        expectFirstBuy,
        label,
      );
    } finally {
      await db.close();
    }
  }
});
