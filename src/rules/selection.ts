import type { RulesConfig } from "../config.ts";
import type { AgentDb } from "../db-interface.ts";
import type { Logger } from "../logger.ts";
import { ACTIVE_RULESET_STATE_KEY, getRulesConfig, isRulesetId, type RulesetId } from "./registry.ts";

export class ActiveRuleset {
  private active: RulesConfig;
  private readonly db: Pick<AgentDb, "getAppState" | "setAppState">;
  private readonly logger: Logger;
  private writes = Promise.resolve();

  constructor(initial: RulesConfig, db: ActiveRuleset["db"], logger: Logger) {
    this.active = Object.freeze({ ...initial });
    this.db = db;
    this.logger = logger;
  }

  current(): RulesConfig {
    return this.active;
  }

  async restore(): Promise<void> {
    const saved = await this.db.getAppState(ACTIVE_RULESET_STATE_KEY);
    if (saved === null) return;
    if (isRulesetId(saved)) this.active = Object.freeze(getRulesConfig(saved));
    else this.logger.warn("saved ruleset unavailable; using configured default", { ruleset_id: this.active.rulesetId });
  }

  activate(id: RulesetId): Promise<void> {
    const write = this.writes.then(async () => {
      const previous = this.active.rulesetId;
      await this.db.setAppState(ACTIVE_RULESET_STATE_KEY, id);
      this.active = Object.freeze(getRulesConfig(id));
      if (previous !== id) this.logger.info("active ruleset changed", { previous, active: id });
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
