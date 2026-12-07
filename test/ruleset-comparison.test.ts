import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRulesets } from "../src/eval/compare-rulesets.ts";
import { demoDataset } from "../src/mock/seed.ts";
import { DEFAULT_RULESET } from "../src/rules/registry.ts";

test("a comparison evaluates each dated policy independently on the same as-of filings", async () => {
  const dataset = demoDataset(new Date("2026-11-24T15:00:00Z"));
  const strict = "2026-12-06-officer-or-breadth";
  const result = await compareRulesets({
    purchasesFiledOn: async (day) => dataset.all.filter((row) => row.filed === day),
    allPurchasesForIssuer: async (cik) => dataset.all.filter((row) => row.issuerCik === cik),
  }, { from: "2026-11-21", to: "2026-11-23", rulesetIds: [DEFAULT_RULESET, strict] });

  assert.equal(result.purchases, 3);
  assert.deepEqual(result.results.map(({ ruleset, signals }) => ({
    ruleset, results: signals.map((signal) => [signal.kind, signal.ruleset?.id]),
  })), [
    { ruleset: DEFAULT_RULESET, results: [["cluster_usa", DEFAULT_RULESET], ["single_usa", DEFAULT_RULESET]] },
    { ruleset: strict, results: [["cluster_usa", strict]] },
  ]);
});
