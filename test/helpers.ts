import { createHash } from "node:crypto";

import type { SignalEvent } from "../src/rules/types.ts";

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
        role: "Consigliere",
        value: 350_000,
        lastDate: "2026-11-19",
        accession: "0001-26-000002",
      },
    ],
    reasons: ["cluster di 2 insider in acquisto negli ultimi 5 giorni"],
    reason_codes: ["cluster", "top_role"],
    score: 75,
    priority: "ALTA",
    title: `$${ticker} · Acme Corporation`,
    summary: "2 insider hanno comprato azioni.",
    accession: "0001-26-000001",
    sec_url:
      "https://www.sec.gov/Archives/edgar/data/1234567/000126000001/0001-26-000001.txt",
    ...overrides,
  };
}
