/**
 * Process entrypoint: config -> database -> connectors -> server -> scheduler.
 *
 * MOCK_MODE seeds two fictional signals through the real pipeline before the
 * server starts, so /api/signals is never empty in the demo. In real mode the
 * EDGAR poller starts immediately and every credential-dependent component
 * reports whether it is disabled.
 */

import { ConfigError, loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { SignalBus } from "./bus.ts";
import { createDatabase } from "./db-factory.ts";
import { createConnectors } from "./connectors/base.ts";
import { TelegramCommands } from "./connectors/telegram-commands.ts";
import { createLlm } from "./agent/llm.ts";
import { AgentLoop } from "./agent/loop.ts";
import { AgentJobs } from "./agent/jobs.ts";
import { JobSlot } from "./agent/job-slot.ts";
import { SecClient } from "./edgar/client.ts";
import { createApp, serve } from "./server.ts";
import { CaptureJobManager } from "./admin/capture-job.ts";
import { seedDemo } from "./mock/seed.ts";
import { ActiveRuleset } from "./rules/selection.ts";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const logger = createLogger(config.logLevel);
  logger.info("starting outsiders agent", {
    mock_mode: config.mockMode,
    port: config.port,
  });

  const db = await createDatabase(config, logger);
  const rulesets = new ActiveRuleset(config.rules, db, logger);
  await rulesets.restore();
  logger.info("active ruleset loaded", { ruleset_id: rulesets.current().rulesetId });
  const bus = new SignalBus();
  const connectors = createConnectors({ config, db, logger });
  const llm = createLlm(config, logger);
  const edgar =
    config.mockMode || !config.secUserAgent
      ? null
      : new SecClient({
          userAgent: config.secUserAgent,
          maxRps: config.edgarMaxRps,
          concurrency: config.edgarConcurrency,
          logger,
        });

  const loop = new AgentLoop({
    config,
    db,
    connectors,
    llm,
    bus,
    logger,
    edgar,
    rulesets,
  });
  const slot = new JobSlot();
  const jobs = new AgentJobs(config, loop, logger, slot, db);
  await jobs.restore();
  const capture = new CaptureJobManager({ config, loop, db, logger, slot, rulesets });
  const telegramCommands = new TelegramCommands({
    config,
    db,
    llm,
    connectors,
    scheduler: () => loop.schedulerStatus(),
    triggerPoll: (reason) => jobs.triggerPoll(reason),
    logger,
    startedAt: Date.now(),
    rulesets,
  });

  if (config.mockMode && (await db.signalCount()) === 0) {
    try {
      const seeded = await seedDemo({ db, loop, logger });
      logger.info("mock database seeded", {
        signals: seeded.signals.length,
        new_signals: seeded.summary.newSignals,
        delivered: seeded.summary.delivered,
      });
    } catch (error) {
      logger.error("mock seed failed, starting with an empty database", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const app = createApp({
    config,
    db,
    bus,
    connectors,
    llm,
    loop,
    jobs,
    telegramCommands,
    capture,
    rulesets,
    logger,
  });
  const server = await serve(app, config.port, logger);
  logger.info("server listening", {
    url: `http://0.0.0.0:${server.port}`,
    health: "/healthz",
    signals: "/api/signals",
    stream: "/api/events",
    admin: config.admin.password ? "/admin" : "disabled (ADMIN_PASSWORD not set)",
  });

  const drain = async (signal: string): Promise<void> => {
    logger.info("shutting down", { signal });
    loop.stop();
    try {
      const drained = await Promise.allSettled([
        server.close(), capture.shutdown(), jobs.shutdown(), telegramCommands.stop(),
      ]);
      for (const result of drained) {
        if (result.status === "rejected") logger.error("shutdown component failed", { error: String(result.reason) });
      }
    } finally {
      await db.close();
    }
  };

  let shutdown: Promise<void> | undefined;
  const stop = (signal: string) => {
    if (shutdown) return;
    const deadline = setTimeout(() => {
      logger.error("shutdown deadline reached");
      process.exit(1);
    }, 45_000);
    deadline.unref();
    shutdown = drain(signal);
    void shutdown.then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandled rejection", {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });

  loop.start(() => jobs.triggerPoll("internal"));
  await telegramCommands.start();
}

void main().catch((error: unknown) => {
  console.error(error instanceof ConfigError || error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
