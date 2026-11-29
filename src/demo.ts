/**
 * Demo entrypoint: seed the two mock signals and print the Telegram payload.
 *
 * Used by scripts/demo.sh. It does not start the HTTP server, so it works in a
 * CI shell and in a Sprite terminal without opening a port.
 */

import { rmSync } from "node:fs";

import { loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { OutsidersDb } from "./db.ts";
import { SignalBus } from "./bus.ts";
import { createConnectors } from "./connectors/base.ts";
import { createLlm } from "./agent/llm.ts";
import { AgentLoop } from "./agent/loop.ts";
import { seedDemo } from "./mock/seed.ts";
import { formatEvent, splitMessage } from "./connectors/telegram.ts";
import { formatEvalTable } from "./eval/returns.ts";

const DEMO_DB = ".tmp/demo.db";

function removeDemoDatabase(): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${DEMO_DB}${suffix}`, { force: true });
  }
}

async function main(): Promise<void> {
  removeDemoDatabase();
  const config = loadConfig({
    ...process.env,
    MOCK_MODE: "true",
    DB_PATH: DEMO_DB,
    LOG_LEVEL: process.env["LOG_LEVEL"] ?? "warn",
  });
  const logger = createLogger(config.logLevel);
  const db = new OutsidersDb(config.dbPath);
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const loop = new AgentLoop({
    config,
    db,
    connectors,
    llm,
    bus,
    logger,
    edgar: null,
  });

  try {
    const seeded = await seedDemo({ db, loop, logger, now: new Date("2026-11-24T15:00:00Z") });
    console.log("Outsiders agent demo · MOCK_MODE=true");
    console.log("Data source: synthetic fixtures, no network calls.");
    console.log("");

    for (const [index, signal] of seeded.signals.entries()) {
      const payload = formatEvent(signal);
      const chunks = splitMessage(payload);
      console.log("=".repeat(74));
      console.log(
        `Signal ${index + 1}/${seeded.signals.length} · ${signal.priority} · ` +
          `${signal.ticker} · ${signal.insider_count} insider${signal.insider_count === 1 ? "" : "s"}`,
      );
      console.log(
        `event_id ${signal.event_id} · score ${signal.score}/100 · ` +
          `${payload.length} characters · ${chunks.length} Telegram message(s)`,
      );
      console.log("=".repeat(74));
      console.log(payload);
      console.log("");
      console.log("Synthetic returns:");
      console.log(formatEvalTable(db.evalsForEvent(signal.event_id)));
      console.log("");
    }

    console.log("=".repeat(74));
    console.log("To start the status page:");
    console.log("  npm run dev");
    console.log("  curl http://localhost:3000/api/signals");
    console.log("=".repeat(74));
  } finally {
    db.close();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
