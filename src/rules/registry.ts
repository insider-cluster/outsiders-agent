export const DEFAULT_RULESET = "2026-12-04-base";

// Keep published IDs stable. Add a new dated entry when the logic changes.
export const RULESETS = {
  [DEFAULT_RULESET]: {
    label: "Baseline",
    confirmation: null,
  },
  "2026-12-06-confirm": {
    label: "Confirmation",
    confirmation: { minBuyers: 4, minTotal: 1_000_000, minTradeDates: 2 },
  },
} as const;

export type RulesetId = keyof typeof RULESETS;

export function isRulesetId(value: string): value is RulesetId {
  return Object.hasOwn(RULESETS, value);
}
