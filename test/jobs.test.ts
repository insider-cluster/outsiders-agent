import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { AgentJobs } from "../src/agent/jobs.ts";
import { JobSlot } from "../src/agent/job-slot.ts";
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
    schedulerStatus: () => ({ running: false }),
    runPoll: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return summary();
    },
    evaluateRecent: async () => 3,
  } as unknown as AgentLoop;
  const jobs = new AgentJobs(config, loop, createLogger("error"));

  const [first, overlappingEval] = await Promise.all([
    jobs.triggerPoll("external"),
    jobs.triggerEval("external"),
  ]);
  assert.equal(first.accepted, true);
  assert.equal(first.reason, "started");
  assert.deepEqual(overlappingEval, { accepted: false, reason: "already_running:poll" });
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
    schedulerStatus: () => ({ running: false }),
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
    schedulerStatus: () => ({ running: false }),
    runPoll: async () => summary(),
    evaluateRecent: async (limit: number) => {
      requested = limit;
      return 2;
    },
  } as unknown as AgentLoop;
  const jobs = new AgentJobs(config, loop, createLogger("error"));
  const result = await jobs.triggerEval("admin");
  assert.equal(result.accepted, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requested, 7);
  assert.equal(jobs.snapshot().last_evaluated, 2);
  const run = jobs.evaluationStatus().last_run;
  assert.equal(run?.run_id, result.run_id);
  assert.equal(run?.reason, "admin");
  assert.equal(run?.evaluated, 2);
  assert.equal(run?.error, null);
  assert.ok(run?.finished_at);
  await jobs.triggerPoll("external");
  assert.deepEqual(jobs.evaluationStatus().last_run, run);
});

test("scheduled evaluations wait for signal work and remember completed sessions", async () => {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  let busy = true;
  let calls = 0;
  let complete!: () => void;
  const loop = {
    schedulerStatus: () => ({ running: busy }),
    evaluateRecent: async () => {
      calls += 1;
      await new Promise<void>((resolve) => { complete = resolve; });
      return 1;
    },
  } as unknown as AgentLoop;
  let last: string | null = null;
  const scheduled = {
    session: "2026-12-04",
    db: {
      getAppState: () => last,
      setAppState: (_key: string, session: string) => { last = session; },
    },
  };
  const jobs = new AgentJobs(config, loop, createLogger("error"));
  assert.equal((await jobs.triggerEval("external", scheduled)).reason, "already_running:agent_loop");
  busy = false;
  assert.equal((await jobs.triggerEval("external", scheduled)).accepted, true);
  assert.equal((await jobs.triggerEval("external", scheduled)).reason, "already_running:eval");
  complete();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterRestart = new AgentJobs(config, loop, createLogger("error"));
  assert.equal((await afterRestart.triggerEval("external", scheduled)).reason, "already_evaluated");
  assert.equal(calls, 1);
});

test("capture reserves job admission and shutdown aborts and joins an accepted poll", async () => {
  const slot = new JobSlot();
  const releaseCapture = slot.acquire("capture");
  assert.ok(releaseCapture);
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  let observedAbort = false;
  const jobs = new AgentJobs(config, {
    schedulerStatus: () => ({
      running: false, enabled: false, interval_seconds: 120, last_run_at: null, polls: 0, last_error: null,
    }),
    async runPoll(signal) {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      observedAbort = true;
      return summary();
    },
    evaluateRecent: async () => 0,
  }, createLogger("error"), slot);
  assert.equal((await jobs.triggerPoll("external")).reason, "already_running:capture");
  releaseCapture();
  assert.equal((await jobs.triggerPoll("internal")).accepted, true);
  await jobs.shutdown();
  assert.equal(observedAbort, true);
  assert.equal(slot.kind, null);
  assert.equal((await jobs.triggerPoll("external")).reason, "shutting_down");
});

test("a partial evaluation does not close the scheduled session", async () => {
  const config = loadConfig({ MOCK_MODE: "true", LOG_LEVEL: "error" });
  let failures = 1;
  const loop = {
    schedulerStatus: () => ({
      running: false, enabled: false, interval_seconds: 120, last_run_at: null, polls: 0, last_error: null,
    }),
    runPoll: async () => summary(),
    evaluateRecent: async () => 0,
    evaluateBatchRecent: async () => ({ written: 1, failed: failures, missing: 1, notDue: 0, notEligible: 0 }),
  };
  let last: string | null = null;
  const scheduled = {
    session: "2026-12-04",
    db: {
      getAppState: () => last,
      setAppState: (_key: string, session: string) => { last = session; },
    },
  };
  const jobs = new AgentJobs(config, loop, createLogger("error"));
  assert.equal((await jobs.triggerEval("external", scheduled)).accepted, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(last, null);
  assert.equal(jobs.evaluationStatus().last_run?.error, "evaluation_partially_failed");
  assert.equal(jobs.evaluationStatus().last_run?.outcome?.written, 1);

  failures = 0;
  assert.equal((await jobs.triggerEval("external", scheduled)).accepted, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(last, scheduled.session);
  assert.equal(jobs.evaluationStatus().last_run?.error, null);
});
