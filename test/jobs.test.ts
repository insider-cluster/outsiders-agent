import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { AgentJobs } from "../src/agent/jobs.ts";
import type { AgentLoop, RunSummary } from "../src/agent/loop.ts";

function summary(): RunSummary {
  return {
    skipped: false,
    purchases: 0,
    newCandidates: 0,
    newSignals: 0,
    duplicates: 0,
    delivered: 0,
    deliveryFailures: 0,
    evaluated: 0,
    triaged: 0,
    feedbackApplied: 0,
    errors: [],
  };
}

test("AgentJobs returns immediately and rejects overlapping polls", async () => {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  let release!: () => void;
  const loop = {
    runPoll: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return summary();
    },
    evaluateRecent: async () => 3,
  } as unknown as AgentLoop;
  const jobs = new AgentJobs(config, loop, createLogger("error"));

  const first = await jobs.triggerPoll("external");
  assert.equal(first.accepted, true);
  assert.equal(first.reason, "started");
  assert.equal(jobs.snapshot().running, "poll");
  assert.ok(jobs.snapshot().last_poll_at_by_reason.external);
  assert.equal(jobs.snapshot().last_poll_at_by_reason.telegram, null);

  const second = await jobs.triggerPoll("telegram");
  assert.equal(second.accepted, false);
  assert.ok(second.reason.startsWith("already_running"));
  assert.equal(
    jobs.snapshot().last_poll_at_by_reason.telegram,
    null,
    "a rejected overlapping poll must not move the Telegram timestamp",
  );

  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(jobs.snapshot().running, null);
  assert.equal(jobs.snapshot().last_reason, "external");
  assert.ok(jobs.snapshot().last_poll_at_by_reason.external);
});

test("AgentJobs records the last poll separately for external and Telegram", async () => {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  const loop = {
    runPoll: async () => summary(),
    evaluateRecent: async () => 0,
  } as unknown as AgentLoop;
  const jobs = new AgentJobs(config, loop, createLogger("error"));

  await jobs.triggerPoll("external");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const afterExternal = jobs.snapshot();
  assert.ok(afterExternal.last_poll_at_by_reason.external);
  assert.equal(afterExternal.last_poll_at_by_reason.telegram, null);

  await jobs.triggerPoll("telegram");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const afterTelegram = jobs.snapshot();
  assert.ok(afterTelegram.last_poll_at_by_reason.external);
  assert.ok(afterTelegram.last_poll_at_by_reason.telegram);

  await jobs.triggerEval("internal");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(
    jobs.snapshot().last_poll_at_by_reason.telegram,
    afterTelegram.last_poll_at_by_reason.telegram,
    "an eval job must not overwrite poll timestamps",
  );
});

test("AgentJobs runs eval as a separate job", async () => {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error", EVAL_BATCH_SIZE: "7" });
  let requested = 0;
  const loop = {
    evaluateRecent: async (limit: number) => {
      requested = limit;
      return 2;
    },
  } as unknown as AgentLoop;
  const jobs = new AgentJobs(config, loop, createLogger("error"));
  const result = await jobs.triggerEval("internal");
  assert.equal(result.accepted, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requested, 7);
  assert.equal(jobs.snapshot().last_evaluated, 2);
});
