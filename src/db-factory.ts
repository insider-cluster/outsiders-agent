import { ConfigError, type AppConfig } from "./config.ts";
import type { Logger } from "./logger.ts";
import { PostgresDb } from "./db-pg.ts";

export async function createDatabase(config: AppConfig, logger: Logger): Promise<PostgresDb> {
  if (!config.databaseUrl) {
    throw new ConfigError(["DATABASE_URL: a PostgreSQL connection is required in mock and live mode"]);
  }
  return PostgresDb.open(config.databaseUrl, logger, config.mockMode
    ? { schema: "outsiders_mock", createSchema: true }
    : undefined);
}
