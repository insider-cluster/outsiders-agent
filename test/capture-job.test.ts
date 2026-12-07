import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CaptureError,
  CaptureJobManager,
  type CaptureTaskHold,
} from "../src/admin/capture-job.ts";
import type { BackfillDay, BackfillOptions, BackfillResult } from "../src/agent/loop.ts";
import { loadConfig } from "../src/config.ts";
import { openTestDb } from "./helpers.ts";
import { createLogger } from "../src/logger.ts";
import { DEFAULT_RULESET } from "../src/rules/registry.ts";
import { ActiveRuleset } from "../src/rules/selection.ts";
import type { AcquireResult, TaskHoldSnapshot } from "../src/sprite/task-hold.ts";

class FakeHold implements CaptureTaskHold {
  calls: string[] = [];
  active = false;
  acquireResult: AcquireResult = { ok: true, available: true, error: null };

  async acquire(): Promise<AcquireResult> {
    this.calls.push("acquire");
    if (!this.acquireResult.ok) return this.acquireResult;
    this.active = true;
    return this.acquireResult;
  }

  async release(): Promise<void> {
    this.calls.push("release");
    this.active = false;
  }

  snapshot(): TaskHoldSnapshot {
    return {
      available: true,
      active: this.active,
      last_refresh_at: null,
      expires_at: null,
      error: null,
    };
  }
}

function makeDay(day: string): BackfillDay {
  return {
    day,
    index_rows: 10,
    form4_filings: 4,
    documents: 4,
    document_errors: 0,
    purchases: 2,
    new_candidates: 1,
    new_signals: 1,
    duplicates: 0,
    delivered: 0,
    skipped: false,
    error: null,
    index_ms: 1,
    documents_ms: 2,
    pipeline_ms: 3,
    total_ms: 6,
  };
}

function fakeLoop(edgarConfigured = true) {
  const calls: string[] = [];
  const versions: BackfillOptions["rulesetId"][] = [];
  let finish: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const loop = {
    schedulerStatus: () => ({
      enabled: false,
      running: false,
      interval_seconds: 0,
      last_run_at: null,
      polls: 0,
      last_error: null,
      edgar_configured: edgarConfigured,
    }),
    async runBackfill(
      options: BackfillOptions,
      hooks: {
        onProgress?: (progress: {
          totalDays: number;
          completedDays: number;
          currentDay: string | null;
          result: BackfillDay | null;
        }) => void | Promise<void>;
      } = {},
    ): Promise<BackfillResult> {
      calls.push(`${options.from}->${options.to}`);
      versions.push(options.rulesetId);
      const day = makeDay(options.from);
      await hooks.onProgress?.({
        totalDays: 1,
        completedDays: 0,
        currentDay: options.from,
        result: null,
      });
      await hooks.onProgress?.({
        totalDays: 1,
        completedDays: 1,
        currentDay: options.from,
        result: day,
      });
      finish?.();
      return {
        from: options.from,
        to: options.to,
        days: [day],
        totals: {
          skipped: false,
          purchases: 2,
          newCandidates: 1,
          newSignals: 1,
          duplicates: 0,
          delivered: 0,
          deliveryFailures: 0,
          evaluated: 0,
          triaged: 1,
          feedbackApplied: 0,
          errors: [],
        },
        cancelled: false,
        started_at: "2026-11-20T00:00:00.000Z",
        finished_at: "2026-11-20T00:00:01.000Z",
      };
    },
  };
  return { loop, calls, versions, done };
}

async function setup() {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Outsiders Test test@example.com",
    LOG_LEVEL: "error",
    ADMIN_PASSWORD: "supersecret",
  });
  const db = await openTestDb();
  const logger = createLogger("error");
  return { config, db, logger };
}

test("capture acquires the Sprite task, persists after the day and releases at the end", async () => {
  const { config, db, logger } = await setup();
  const hold = new FakeHold();
  const { loop, done } = fakeLoop();
  try {
    const manager = new CaptureJobManager({ config, loop, db, logger, hold });
    const started = await manager.start({
      from: "2026-11-20",
      to: "2026-11-20",
      max_documents_per_day: 10,
    });
    assert.equal(started.state, "running");
    assert.equal(started.task.active, true);
    await done;
    await new Promise((resolve) => setTimeout(resolve, 10));

    const status = manager.status();
    assert.equal(status.state, "completed");
    assert.equal(status.completed_days, 1);
    assert.equal(status.task.active, false);
    assert.deepEqual(hold.calls, ["acquire", "release"]);

    const raw = await db.getAppState("capture:current");
    assert.ok(raw);
    const stored = JSON.parse(raw) as {
      version: number;
      snapshot: { state: string; completed_days: number; days: BackfillDay[] };
    };
    assert.equal(stored.version, 1);
    assert.equal(stored.snapshot.state, "completed");
    assert.equal(stored.snapshot.completed_days, 1);
    assert.equal(stored.snapshot.days[0]?.day, "2026-11-20");
  } finally {
    await db.close();
  }
});

test("capture resumes from the next day using the saved ruleset after activation changes", async () => {
  const { config, db, logger } = await setup();
  const hold = new FakeHold();
  const { loop, calls, versions, done } = fakeLoop();
  try {
    await db.setAppState(
      "capture:current",
      JSON.stringify({
        version: 1,
        snapshot: {
          state: "running",
          request: {
            from: "2026-11-20",
            to: "2026-11-22",
            maxDocumentsPerDay: 10,
            force: false,
            deliver: false,
            rulesetId: DEFAULT_RULESET,
          },
          total_days: 3,
          completed_days: 1,
          current_day: "2026-11-21",
          started_at: "2026-11-20T00:00:00.000Z",
          finished_at: null,
          error: null,
          last_day: makeDay("2026-11-20"),
          days: [makeDay("2026-11-20")],
          result: null,
        },
      }),
    );
    const rulesets = new ActiveRuleset(config.rules, db, logger);
    await rulesets.activate("2026-12-06-officer-or-breadth");
    const manager = new CaptureJobManager({ config, loop, db, logger, hold, rulesets });
    await manager.whenReady();
    assert.equal(manager.status().state, "interrupted");

    const resumed = await manager.resume();
    assert.equal(resumed.state, "running");
    await done;
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(calls, ["2026-11-21->2026-11-22"]);
    assert.deepEqual(versions, [DEFAULT_RULESET]);
    const status = manager.status();
    assert.equal(status.state, "completed");
    assert.equal(status.days.length, 2);
    assert.deepEqual(
      status.days.map((day) => day.day),
      ["2026-11-20", "2026-11-21"],
    );
    assert.deepEqual(hold.calls, ["acquire", "release"]);
  } finally {
    await db.close();
  }
});

test("resume retries a failed day without duplicating it", async () => {
  const { config, db, logger } = await setup();
  const hold = new FakeHold();
  const { loop, calls, done } = fakeLoop();
  try {
    const failedDay = { ...makeDay("2026-11-20"), error: "EDGAR returned 403" };
    await db.setAppState(
      "capture:current",
      JSON.stringify({
        version: 1,
        snapshot: {
          state: "failed",
          request: {
            from: "2026-11-20",
            to: "2026-11-21",
            maxDocumentsPerDay: 10,
            force: false,
            deliver: false,
          },
          total_days: 2,
          completed_days: 1,
          current_day: null,
          started_at: "2026-11-20T00:00:00.000Z",
          finished_at: "2026-11-20T00:00:01.000Z",
          error: "boom",
          last_day: failedDay,
          days: [failedDay],
          result: null,
        },
      }),
    );
    const manager = new CaptureJobManager({ config, loop, db, logger, hold });
    await manager.whenReady();
    await manager.resume();
    await done;
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(calls, ["2026-11-20->2026-11-21"]);
    const status = manager.status();
    assert.equal(status.state, "completed");
    assert.deepEqual(
      status.days.map((day) => day.day),
      ["2026-11-20"],
    );
  } finally {
    await db.close();
  }
});

test("capture refuses to start when the Sprite task cannot be acquired", async () => {
  const { config, db, logger } = await setup();
  const hold = new FakeHold();
  hold.acquireResult = { ok: false, available: true, error: "boom" };
  const { loop } = fakeLoop();
  try {
    const manager = new CaptureJobManager({ config, loop, db, logger, hold });
    await assert.rejects(
      () =>
        manager.start({
          from: "2026-11-20",
          to: "2026-11-20",
          max_documents_per_day: 10,
        }),
      (error: unknown) =>
        error instanceof CaptureError && error.code === "sprite_task_unavailable",
    );
    assert.equal(manager.status().state, "idle");
    assert.equal(await db.getAppState("capture:current"), null);
  } finally {
    await db.close();
  }
});

test("analysis can start without EDGAR and reserves the only job slot before acquiring its lease", async () => {
  const { config, db, logger } = await setup();
  const hold = new FakeHold();
  const { loop, done } = fakeLoop(false);
  const manager = new CaptureJobManager({ config, loop, db, logger, hold });
  const dates = { from: "2026-11-20", to: "2026-11-20" };
  try {
    await assert.rejects(
      manager.start({ ...dates, mode: "download" }),
      (error: unknown) => error instanceof CaptureError && error.code === "capture_unavailable",
    );
    const analysis = manager.start({ ...dates, mode: "analysis" });
    await assert.rejects(
      manager.start({ ...dates, mode: "analysis" }),
      (error: unknown) => error instanceof CaptureError && error.code === "capture_running",
    );
    assert.equal((await analysis).request?.mode, "analysis");
    await done;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(hold.calls, ["acquire", "release"]);
  } finally {
    await db.close();
  }
});
