import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import {
  clusterEventId,
  evaluatePurchase,
  isStateExpired,
} from "../src/rules/cluster.ts";
import type {
  CorrelationState,
  Purchase,
  RuleOptions,
} from "../src/rules/types.ts";

const NOW = new Date("2026-11-20T12:00:00.000Z");

const OPTIONS: RuleOptions = {
  clusterDays: 5,
  clusterMinInsiders: 2,
  minBuyCluster: 10_000,
  minTotal: 500_000,
  bigTrade: 1_000_000,
  stakeJumpPct: 25,
  dropPct: 15,
  expireDays: 10,
  singleBigEnabled: true,
};

function purchase(overrides: Partial<Purchase> = {}): Purchase {
  const base: Purchase = {
    accession: "0001-26-000001",
    filed: "2026-11-20",
    issuerCik: "0001234567",
    issuerName: "Acme Corporation",
    ticker: "ACMR",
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
    stakeChangePct: 2,
  };
  const merged = { ...base, ...overrides };
  if (overrides.value === undefined) {
    merged.value = Math.round(merged.shares * merged.price * 100) / 100;
  }
  if (overrides.stakeChangePct === undefined && merged.sharesAfter > merged.shares) {
    merged.stakeChangePct =
      Math.round((merged.shares / (merged.sharesAfter - merged.shares)) * 1000) / 10;
  }
  return merged;
}

function buyer(
  ownerCik: string,
  ownerName: string,
  value: number,
  overrides: Partial<Purchase> = {},
): Purchase {
  return purchase({
    ownerCik,
    ownerName,
    value,
    shares: value / 100,
    price: 100,
    ...overrides,
  });
}

function stateFor(
  key: string,
  lastCount: number,
  expiresAt: string,
): CorrelationState {
  return {
    key,
    lastCount,
    lastTotal: 600_000,
    lastEventId: "previous",
    expiresAt,
  };
}

const recentContext = { now: NOW, previousBuyDate: "2026-06-01" };

test("the default cluster rule waits for a third qualifying insider", () => {
  const rules = loadConfig({}).rules;
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000);
  const third = buyer("0007654323", "Lin Chen", 100_000);
  assert.equal(evaluatePurchase(second, [first], rules, recentContext), null);
  const decision = evaluatePurchase(third, [first, second], rules, recentContext);

  assert.ok(decision);
  assert.equal(decision.count, 3);
  assert.equal(decision.total, 700_000);
  assert.equal(decision.event.kind, "cluster_usa");
  assert.equal(decision.event.ticker, "ACMR");
  assert.equal(decision.event.priority, "MEDIUM");
  assert.equal(decision.event.event_id.length, 32);
  assert.ok(decision.event.reasons.some((reason) => reason.includes("cluster of 3 insiders")));
});

test("experimental clusters need a qualifying officer or enough buying across dates", () => {
  const rules = loadConfig({ ACTIVE_RULESET: "2026-12-06-officer-or-breadth" }).rules;
  const first = buyer("1", "First", 250_000);
  const second = buyer("2", "Second", 250_000);
  const third = buyer("3", "Third", 250_000);
  const fourth = buyer("4", "Fourth", 250_000);
  const officer = { ...first, isOfficer: true, officerTitle: "CFO" };

  assert.equal(evaluatePurchase(third, [first, second], rules, recentContext), null);
  assert.equal(evaluatePurchase(third, [officer, second], rules, recentContext)?.count, 3);
  const smallOfficer = buyer("5", "Small officer", rules.minBuyCluster - 1, { isOfficer: true });
  assert.equal(evaluatePurchase(third, [first, second, smallOfficer], rules, recentContext), null);
  assert.equal(evaluatePurchase(fourth, [first, second, third], rules, recentContext), null);

  const earlier = { ...first, tradeDate: "2026-11-18" };
  const smaller = { ...fourth, value: 249_999 };
  assert.equal(evaluatePurchase(smaller, [earlier, second, third], rules, recentContext), null);
  const confirmed = evaluatePurchase(fourth, [earlier, second, third], rules, recentContext);
  assert.equal(confirmed?.count, 4);
  assert.equal(confirmed.event.ruleset?.id, "2026-12-06-officer-or-breadth");
  assert.equal(confirmed.event.ruleset?.settings.minTotal, rules.minTotal);
});

test("experimental single-big trades need a material stake increase", () => {
  const rules = loadConfig({ ACTIVE_RULESET: "2026-12-06-officer-or-breadth" }).rules;
  const trade = buyer("1", "Officer", rules.bigTrade, {
    isOfficer: true, officerTitle: "CFO", stakeChangePct: rules.stakeJumpPct - 1,
  });
  assert.equal(evaluatePurchase(trade, [], loadConfig({}).rules, recentContext)?.event.kind, "single_usa");
  assert.equal(evaluatePurchase(trade, [], rules, recentContext), null);
  const confirmed = { ...trade, stakeChangePct: rules.stakeJumpPct };
  assert.equal(evaluatePurchase(confirmed, [], rules, recentContext)?.event.kind, "single_usa");
  assert.equal(evaluatePurchase(confirmed, [], { ...rules, singleBigEnabled: false }, recentContext), null);
});

test("identical trade amounts still count separately without a matching ownership link", () => {
  const first = buyer("0007654321", "Buyer Inc", 300_000, {
    ownership: { type: "D", nature: "", security: "Common stock" },
  });
  const second = buyer("0007654322", "Marco Rossi", 300_000, {
    accession: "0001-26-000002",
    ownership: { type: "I", nature: "Held indirectly through Other Inc.", security: "Common stock" },
  });
  const decision = evaluatePurchase(second, [first], OPTIONS, recentContext);
  assert.equal(decision?.event.insider_count, 2);
  assert.equal(decision?.event.total_value, 600_000);
});

test("cluster below the total threshold is ignored", () => {
  const first = buyer("0007654321", "Jane Doe", 200_000);
  const second = buyer("0007654322", "Marco Rossi", 200_000);
  const decision = evaluatePurchase(second, [first, second], OPTIONS, recentContext);
  assert.equal(decision, null);
});

test("an insider below the per-insider floor does not join a cluster", () => {
  const small = buyer("0007654321", "Jane Doe", 5_000);
  const large = buyer("0007654322", "Marco Rossi", 600_000);
  const decision = evaluatePurchase(large, [small, large], OPTIONS, recentContext);

  assert.equal(decision, null);
});

test("cluster totals sum every purchase of a qualifying insider", () => {
  const first = buyer("0007654321", "Jane Doe", 20_000, {
    accession: "0001-26-000001",
  });
  const extra = buyer("0007654321", "Jane Doe", 300_000, {
    accession: "0001-26-000002",
    tradeDate: "2026-11-18",
  });
  const second = buyer("0007654322", "Marco Rossi", 300_000);
  const decision = evaluatePurchase(second, [first, extra, second], OPTIONS, recentContext);

  assert.ok(decision);
  assert.equal(decision.count, 2);
  assert.equal(decision.total, 620_000);
  const jane = decision.event.members.find((member) => member.ownerCik === "0007654321");
  assert.ok(jane);
  assert.equal(jane.value, 320_000);
});

test("event id is stable across history order and restarts", () => {
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000);

  const forward = evaluatePurchase(second, [first, second], OPTIONS, recentContext);
  const reverse = evaluatePurchase(second, [second, first], OPTIONS, recentContext);
  const again = evaluatePurchase(second, [first, second], OPTIONS, {
    ...recentContext,
    now: new Date("2026-11-21T08:00:00.000Z"),
  });

  assert.ok(forward && reverse && again);
  assert.equal(forward.event.event_id, reverse.event.event_id);
  assert.equal(forward.event.event_id, again.event.event_id);
});

test("event id depends on members but not on the total amount", () => {
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000);
  const richer = buyer("0007654321", "Jane Doe", 350_000, {
    accession: "0001-26-000002",
  });
  const third = buyer("0007654323", "Lin Chen", 300_000);

  const base = evaluatePurchase(second, [first, second], OPTIONS, recentContext);
  const moreMoney = evaluatePurchase(second, [first, richer, second], OPTIONS, recentContext);
  const newMember = evaluatePurchase(third, [first, second, third], OPTIONS, recentContext);

  assert.ok(base && moreMoney && newMember);
  assert.equal(base.event.event_id, moreMoney.event.event_id);
  assert.notEqual(base.event.event_id, newMember.event.event_id);
  assert.equal(
    base.event.event_id,
    clusterEventId("ACMR", 5, ["0007654321", "0007654322"]),
  );
});

test("unexpired cluster with the same member count is suppressed", () => {
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000);
  const state = stateFor("cluster:cik:0001234567", 2, "2026-11-25T12:00:00.000Z");

  const decision = evaluatePurchase(second, [first, second], OPTIONS, {
    ...recentContext,
    state,
  });
  assert.equal(decision, null);
  assert.equal(isStateExpired(state, NOW), false);
});

test("expired cluster can be republished", () => {
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000);
  const state = stateFor("cluster:cik:0001234567", 2, "2026-11-19T12:00:00.000Z");

  const decision = evaluatePurchase(second, [first, second], OPTIONS, {
    ...recentContext,
    state,
  });
  assert.ok(decision);
  assert.equal(isStateExpired(state, NOW), true);
});

test("a new insider republishes the cluster with a new event id", () => {
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000);
  const third = buyer("0007654323", "Lin Chen", 300_000);
  const state = stateFor("cluster:cik:0001234567", 2, "2026-11-25T12:00:00.000Z");

  const decision = evaluatePurchase(third, [first, second, third], OPTIONS, {
    ...recentContext,
    state,
  });
  assert.ok(decision);
  assert.equal(decision.count, 3);
  assert.notEqual(decision.event.event_id, "previous");
});

test("single large purchase by a top executive is significant", () => {
  const only = purchase({
    value: 1_200_000,
    shares: 12_000,
    price: 100,
    sharesAfter: 100_000,
    role: "Chief Financial Officer",
    officerTitle: "CFO",
    isOfficer: true,
    isDirector: false,
  });
  const decision = evaluatePurchase(only, [only], OPTIONS, recentContext);

  assert.ok(decision);
  assert.equal(decision.event.kind, "single_usa");
  assert.ok(decision.event.reasons.some((reason) => reason.includes("leadership")));
  assert.ok(decision.event.reasons.some((reason) => reason.includes("above $1 million")));
});

test("single purchase is stable across restarts and deduplicated", () => {
  const only = purchase({
    value: 1_200_000,
    shares: 12_000,
    sharesAfter: 100_000,
    role: "Chief Financial Officer",
    officerTitle: "CFO",
    isOfficer: true,
  });
  const first = evaluatePurchase(only, [only], OPTIONS, recentContext);
  const second = evaluatePurchase(only, [only], OPTIONS, recentContext);
  assert.ok(first && second);
  assert.equal(first.event.event_id, second.event.event_id);

  const state = stateFor(first.stateKey, 1, "2026-11-25T12:00:00.000Z");
  const suppressed = evaluatePurchase(only, [only], OPTIONS, {
    ...recentContext,
    state,
  });
  assert.equal(suppressed, null);

  const expired = evaluatePurchase(only, [only], OPTIONS, {
    ...recentContext,
    state: stateFor(first.stateKey, 1, "2026-11-19T12:00:00.000Z"),
  });
  assert.ok(expired);
});

test("big trade without top role, first purchase or stake jump is ignored", () => {
  const only = purchase({
    value: 2_000_000,
    shares: 20_000,
    sharesAfter: 1_000_000,
    role: "Director",
    officerTitle: "",
    isOfficer: false,
  });
  const decision = evaluatePurchase(only, [only], OPTIONS, recentContext);
  assert.equal(decision, null);
});

test("a one-month price drop adds the drop reason and score", () => {
  const only = purchase({
    value: 1_100_000,
    shares: 30_000,
    sharesAfter: 130_000,
    role: "Director",
    isOfficer: false,
  });
  const baseline = evaluatePurchase(only, [only], OPTIONS, recentContext);
  const dropped = evaluatePurchase(only, [only], OPTIONS, {
    ...recentContext,
    enrichment: { change1m: -20.5 },
  });
  const mild = evaluatePurchase(only, [only], OPTIONS, {
    ...recentContext,
    enrichment: { change1m: -5 },
  });

  assert.ok(baseline && dropped && mild);
  assert.ok(!(baseline.event.reasons ?? []).some((reason) => reason.includes("stock drop")));
  assert.ok((dropped.event.reasons ?? []).some((reason) => reason.includes("stock drop")));
  assert.ok(dropped.event.score > baseline.event.score);
  assert.equal(mild.event.score, baseline.event.score);
});

test("a stake jump makes a big trade significant", () => {
  const only = purchase({
    value: 1_100_000,
    shares: 30_000,
    sharesAfter: 130_000,
    role: "Director",
    isOfficer: false,
  });
  const decision = evaluatePurchase(only, [only], OPTIONS, recentContext);

  assert.ok(decision);
  assert.equal(decision.event.kind, "single_usa");
  assert.ok(decision.event.reasons.some((reason) => reason.includes("personal stake")));
});

test("small single purchase is ignored", () => {
  const only = purchase({ value: 50_000, shares: 500, sharesAfter: 51_000 });
  const decision = evaluatePurchase(only, [only], OPTIONS, {
    now: NOW,
    previousBuyDate: null,
  });
  assert.equal(decision, null);
});

test("non-US purchases are ignored", () => {
  const first = buyer("0007654321", "Jane Doe", 300_000);
  const second = buyer("0007654322", "Marco Rossi", 300_000, { market: "IT" });
  const decision = evaluatePurchase(second, [first, second], OPTIONS, recentContext);
  assert.equal(decision, null);
});

test("cluster kind wins when a single big trade also qualifies", () => {
  const first = buyer("0007654321", "Jane Doe", 1_200_000, {
    role: "Chief Executive Officer",
    officerTitle: "CEO",
    isOfficer: true,
  });
  const second = buyer("0007654322", "Marco Rossi", 1_200_000);
  const decision = evaluatePurchase(second, [first, second], OPTIONS, recentContext);

  assert.ok(decision);
  assert.equal(decision.event.kind, "cluster_usa");
  assert.equal(decision.event.priority, "HIGH");
});

test("single big trade can be disabled by configuration", () => {
  const only = purchase({
    value: 1_200_000,
    shares: 12_000,
    sharesAfter: 100_000,
    role: "Chief Executive Officer",
    officerTitle: "CEO",
    isOfficer: true,
  });
  const decision = evaluatePurchase(only, [only], {
    ...OPTIONS,
    singleBigEnabled: false,
  }, recentContext);
  assert.equal(decision, null);
});
