import { createHash, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { PostgresDb } from "../src/db-pg.ts";
import { createLogger } from "../src/logger.ts";

import type { SignalEvent } from "../src/rules/types.ts";

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL to a disposable PostgreSQL database before running integration tests");
  return url;
}

export function openTestDb(): Promise<PostgresDb> {
  return PostgresDb.openTemporary(testDatabaseUrl(), createLogger("error"));
}

export async function testSchema(t: TestContext) {
  const schema = `outsiders_fixture_${randomUUID().replaceAll("-", "")}`;
  const connectionString = testDatabaseUrl();
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, ssl: true });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await pool.end();
    throw error;
  }
  t.after(async () => {
    try {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });
  return {
    pool,
    open: () => PostgresDb.open(connectionString, createLogger("error"), { schema }),
  };
}

export function makeSignal(overrides: Partial<SignalEvent> = {}): SignalEvent {
  const ticker = overrides.ticker ?? "ACMR";
  const eventId =
    overrides.event_id ??
    createHash("sha1").update(`test:${ticker}:${Math.random()}`, "utf8").digest("hex").slice(0, 32);
  return {
    event_id: eventId,
    generated_at: "2026-11-20T12:00:00.000Z",
    kind: "cluster_usa",
    source: "sec_form4",
    market: "US",
    currency: "USD",
    ticker,
    issuer_cik: "0001234567",
    issuer_name: "Acme Corporation",
    window_days: 5,
    insider_count: 2,
    total_value: 700_000,
    min_insiders: 2,
    min_total: 500_000,
    trigger_owner_name: "Jane Doe",
    trigger_value: 350_000,
    members: [
      {
        ownerCik: "0007654321",
        ownerName: "Jane Doe",
        role: "Chief Executive Officer",
        value: 350_000,
        lastDate: "2026-11-19",
        accession: "0001-26-000001",
      },
      {
        ownerCik: "0007654322",
        ownerName: "Marco Rossi",
        role: "Director",
        value: 350_000,
        lastDate: "2026-11-19",
        accession: "0001-26-000002",
      },
    ],
    reasons: ["cluster of 2 insiders buying in the last 5 days"],
    reason_codes: ["cluster", "top_role"],
    score: 75,
    priority: "HIGH",
    title: `$${ticker} · Acme Corporation`,
    summary: "2 insiders bought shares.",
    accession: "0001-26-000001",
    sec_url:
      "https://www.sec.gov/Archives/edgar/data/1234567/000126000001/0001-26-000001.txt",
    ...overrides,
  };
}
