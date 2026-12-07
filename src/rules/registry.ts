import { z } from "zod";
import MinimumClusterSize from "./rulesets/2026-12-04-min-cluster-size.ts";
import OfficerOrBreadth from "./rulesets/2026-12-06-officer-or-breadth.ts";
import type { Ruleset } from "./types.ts";

export const DEFAULT_RULESET = "2026-12-04-min-cluster-size";
export const ACTIVE_RULESET_STATE_KEY = "rules:active";

const definitions = {
  "2026-12-04-min-cluster-size": new MinimumClusterSize(),
  "2026-12-06-officer-or-breadth": new OfficerOrBreadth(),
} satisfies Record<string, Ruleset>;

export type RulesetId = keyof typeof definitions;
export const RULESETS: Readonly<Record<RulesetId, Ruleset>> = Object.freeze(definitions);

const metadataSchema = z.object({
  label: z.string().min(1),
  thresholds: z.strictObject({
    clusterDays: z.number().int().positive(),
    minBuyCluster: z.number().nonnegative(),
    clusterMinInsiders: z.number().int().positive(),
    minTotal: z.number().nonnegative(),
    bigTrade: z.number().positive(),
    stakeJumpPct: z.number().nonnegative(),
    dropPct: z.number().min(0).max(100),
    expireDays: z.number().int().positive(),
    singleBigEnabled: z.boolean(),
  }),
  description: z.object({ cluster: z.string().min(1), single: z.string().min(1) }),
  clusterCodePreamble: z.string().optional(),
  singleCodePreamble: z.string().optional(),
  clusterReasons: z.record(z.string(), z.string().min(1)).optional(),
});

for (const [id, ruleset] of Object.entries(RULESETS)) {
  if (!/^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ||
    !z.iso.date().safeParse(id.slice(0, 10)).success || !metadataSchema.safeParse(ruleset.metadata).success) {
    throw new Error(`Invalid registered ruleset: ${id}`);
  }
  Object.freeze(ruleset.metadata.description);
  Object.freeze(ruleset.metadata.thresholds);
  if (ruleset.metadata.clusterReasons) Object.freeze(ruleset.metadata.clusterReasons);
  Object.freeze(ruleset.metadata);
  Object.freeze(ruleset);
}

export function getRuleset(id: RulesetId): Ruleset {
  const ruleset = isRulesetId(id) ? RULESETS[id] : undefined;
  if (!ruleset) throw new Error(`Unknown ruleset: ${id}`);
  return ruleset;
}

export function getRulesConfig(rulesetId: RulesetId) {
  return { ...getRuleset(rulesetId).metadata.thresholds, rulesetId };
}

export function isRulesetId(value: string): value is RulesetId {
  return Object.hasOwn(RULESETS, value);
}
