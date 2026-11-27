/**
 * Database factory.
 *
 * - mock mode / tests: SQLite, so the demo is offline and deterministic;
 * - real mode with DATABASE_URL: Supabase Postgres;
 * - real mode without DATABASE_URL: local SQLite (legacy behaviour).
 */

import type { AppConfig } from "./config.ts";
import type { AgentDb } from "./db-interface.ts";
import type { Logger } from "./logger.ts";
import { OutsidersDb } from "./db.ts";
import { PostgresDb } from "./db-pg.ts";

export async function createDatabase(config: AppConfig, logger: Logger): Promise<AgentDb> {
  if (config.databaseUrl && !config.mockMode) {
    logger.info("using Supabase Postgres", { backend: "postgres" });
    return PostgresDb.open(config.databaseUrl, logger);
  }
  logger.info("using SQLite", { path: config.dbPath });
  return new OutsidersDb(config.dbPath);
}
