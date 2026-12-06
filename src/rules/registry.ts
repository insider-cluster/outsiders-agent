import { readdir } from "node:fs/promises";
import { extname } from "node:path";
import type { Ruleset } from "./types.ts";

export const DEFAULT_RULESET = "2026-12-04-min-cluster-size";
export const ACTIVE_RULESET_STATE_KEY = "rules:active";

export type RulesetId = string;

async function loadRulesets(): Promise<Readonly<Record<RulesetId, Ruleset>>> {
  const directory = new URL("./rulesets/", import.meta.url);
  const extension = extname(new URL(import.meta.url).pathname);
  const filenames = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && extname(entry.name) === extension)
    .map((entry) => entry.name)
    .sort();
  const entries = await Promise.all(filenames.map(async (filename) => {
    const id = filename.slice(0, -extension.length);
    if (!/^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw new Error(`Invalid ruleset filename: ${filename}. Use YYYY-MM-DD-short-name${extension}.`);
    }
    const { default: RulesetClass } = await import(new URL(filename, directory).href) as { default: new () => Ruleset };
    if (typeof RulesetClass !== "function") throw new Error(`${filename} must default-export a ruleset class.`);
    const ruleset = new RulesetClass();
    if (!ruleset.metadata || typeof ruleset.qualityMinimumCluster !== "function" ||
      typeof ruleset.qualitySingleTrade !== "function") {
      throw new Error(`Invalid ruleset implementation: ${filename}.`);
    }
    return [id, ruleset] as const;
  }));
  return Object.freeze(Object.fromEntries(entries));
}

export const RULESETS = await loadRulesets();
if (!Object.hasOwn(RULESETS, DEFAULT_RULESET)) throw new Error(`Default ruleset ${DEFAULT_RULESET} is missing.`);

export function getRuleset(id: RulesetId): Ruleset {
  const ruleset = Object.hasOwn(RULESETS, id) ? RULESETS[id] : undefined;
  if (!ruleset) throw new Error(`Unknown ruleset: ${id}`);
  return ruleset;
}

export function getRulesConfig(rulesetId: RulesetId) {
  return { ...getRuleset(rulesetId).metadata.thresholds, rulesetId };
}

export function isRulesetId(value: string): boolean {
  return Object.hasOwn(RULESETS, value);
}
