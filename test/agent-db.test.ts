import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { OutsidersDb } from "../src/db.ts";
import { makeSignal } from "./helpers.ts";

function tempDbPath(label: string): string {
  // A fresh checkout has no `.tmp/`: only the demo/smoke scripts create it.
  mkdirSync(".tmp", { recursive: true });
  return `.tmp/test-${label}-${process.pid}-${Math.random().toString(16).slice(2)}.db`;
}

function removeFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

function oldSignalsSchema(): string {
  return `
    CREATE TABLE signals (
      event_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      ticker TEXT NOT NULL,
      issuer_cik TEXT NOT NULL,
      issuer_name TEXT NOT NULL,
      window_days INTEGER NOT NULL,
      insider_count INTEGER NOT NULL,
      total_value REAL NOT NULL,
      score INTEGER NOT NULL,
      priority TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      generated_at TEXT NOT NULL,
      payload TEXT NOT NULL,
      synthetic INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `;
}

test("signals.status migration is additive and idempotent on an old database", () => {
  const path = tempDbPath("migration");
  removeFiles(path);
  try {
    const signal = makeSignal();
    const legacy = new DatabaseSync(path);
    legacy.exec(oldSignalsSchema());
    legacy
      .prepare(`
        INSERT INTO signals (
          event_id, kind, ticker, issuer_cik, issuer_name, window_days, insider_count,
          total_value, score, priority, title, summary, generated_at, payload, synthetic, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        signal.event_id,
        signal.kind,
        signal.ticker,
        signal.issuer_cik,
        signal.issuer_name,
        signal.window_days,
        signal.insider_count,
        signal.total_value,
        signal.score,
        signal.priority,
        signal.title,
        signal.summary,
        signal.generated_at,
        JSON.stringify(signal),
        0,
        new Date().toISOString(),
      );
    legacy.close();

    const first = new OutsidersDb(path);
    assert.equal(first.getSignal(signal.event_id)?.status, "alert");
    first.close();

    const second = new OutsidersDb(path);
    const columns = second
      .listSignals(10)
      .map((item) => item.status)
      .filter((status) => status !== undefined);
    assert.deepEqual(columns, ["alert"]);
    const raw = new DatabaseSync(path);
    const info = raw.prepare("PRAGMA table_info(signals)").all();
    raw.close();
    second.close();
    assert.equal(info.filter((column) => column["name"] === "status").length, 1);
  } finally {
    removeFiles(path);
  }
});

test("new signals default to alert and can be inserted as watchlist", () => {
  const db = new OutsidersDb(":memory:");
  try {
    const alert = makeSignal();
    const watch = makeSignal({ ticker: "NOVA" });
    assert.equal(db.insertSignal(alert), true);
    assert.equal(db.insertSignal(watch, false, "watchlist"), true);
    assert.equal(db.getSignal(alert.event_id)?.status, "alert");
    assert.equal(db.getSignal(watch.event_id)?.status, "watchlist");
    const statuses = new Map(db.listSignals(10).map((item) => [item.event_id, item.status]));
    assert.equal(statuses.get(alert.event_id), "alert");
    assert.equal(statuses.get(watch.event_id), "watchlist");
  } finally {
    db.close();
  }
});

test("selected candidates left by an interrupted run are requeued", () => {
  const db = new OutsidersDb(":memory:");
  try {
    const event = makeSignal();
    db.insertCandidate({
      event,
      baseScore: 70,
      weightedScore: 70,
      reasonCodes: event.reason_codes ?? [],
      status: "selected",
    });
    assert.equal(db.requeueSelectedCandidates(), 1);
    assert.equal(db.getCandidate(event.event_id)?.status, "pending");
    assert.equal(db.requeueSelectedCandidates(), 0);
  } finally {
    db.close();
  }
});

test("candidates are deduplicated by event id and rejected ids are final", () => {
  const db = new OutsidersDb(":memory:");
  try {
    const event = makeSignal();
    const input = {
      event,
      baseScore: 75,
      weightedScore: 75,
      reasonCodes: event.reason_codes ?? [],
      accession: event.accession,
    };
    assert.equal(db.insertCandidate(input), true);
    assert.equal(db.insertCandidate(input), false);
    assert.equal(db.pendingCandidates(10).length, 1);

    db.updateCandidateStatus(event.event_id, "rejected");
    assert.equal(db.insertCandidate(input), false);
    assert.equal(db.pendingCandidates(10).length, 0);
    assert.equal(db.getCandidate(event.event_id)?.status, "rejected");
  } finally {
    db.close();
  }
});

test("news items deduplicate by event id and URL", () => {
  const db = new OutsidersDb(":memory:");
  try {
    const event = makeSignal();
    const item = {
      title: "Acme insider buying",
      url: "https://news.example.invalid/acme",
      source: "test",
      publishedAt: "2026-11-20",
      relevance: 80,
      reason: "keyword ticker",
    };
    assert.equal(db.insertNewsItems(event.event_id, [item]), 1);
    assert.equal(db.insertNewsItems(event.event_id, [item]), 0);
    assert.equal(db.newsForEvent(event.event_id).length, 1);
  } finally {
    db.close();
  }
});

test("agent decisions are listed and filterable by stage and action", () => {
  const db = new OutsidersDb(":memory:");
  try {
    const event = makeSignal();
    db.insertDecision({
      eventId: event.event_id,
      stage: "triage",
      action: "selected",
      priority: "HIGH",
      confidence: 80,
      rationale: "selected",
      model: "test",
      promptVersion: "v1",
      fallback: false,
      inputSummary: { ticker: event.ticker, sec_url: event.sec_url },
      output: {},
    });
    db.insertDecision({
      eventId: event.event_id,
      stage: "final",
      action: "alert",
      priority: "HIGH",
      confidence: 82,
      rationale: "alert with reason",
      model: "test",
      promptVersion: "v1",
      fallback: false,
      inputSummary: { ticker: event.ticker, sec_url: event.sec_url },
      output: {},
    });
    assert.equal(db.listDecisions(10).length, 2);
    assert.equal(db.listDecisions(10, { stage: "final" }).length, 1);
    assert.equal(db.listDecisions(10, { action: "alert" })[0]?.ticker, "ACMR");
    assert.equal(db.listDecisions(10, { action: "alert" })[0]?.secUrl, event.sec_url);
  } finally {
    db.close();
  }
});
