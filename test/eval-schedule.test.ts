import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluationWindow } from "../scripts/eval-schedule.ts";
import { loadConfig } from "../src/config.ts";

test("the clock targets 19:00 Eastern, accounting for daylight saving and UTC midnight", () => {
  assert.deepEqual(evaluationWindow(new Date("2026-12-04T23:30:00Z")), {
    session: "2026-12-04", waitMs: 30 * 60_000,
  });
  assert.deepEqual(evaluationWindow(new Date("2026-12-05T00:00:00Z")), {
    session: "2026-12-04", waitMs: 0,
  });
  assert.deepEqual(evaluationWindow(new Date("2026-08-03T22:59:59.500Z")), {
    session: "2026-08-03", waitMs: 500,
  });
  assert.equal(evaluationWindow(new Date("2026-08-03T19:00:00Z")), null);
  assert.equal(evaluationWindow(new Date("2026-08-04T00:16:00Z")), null);
});

test("the clock honors early closes, holidays and weekends", () => {
  assert.deepEqual(evaluationWindow(new Date("2026-11-27T20:45:00Z")), {
    session: "2026-11-27", waitMs: 15 * 60_000,
  });
  assert.deepEqual(evaluationWindow(new Date("2028-07-03T20:00:00Z")), {
    session: "2028-07-03", waitMs: 0,
  });
  assert.equal(evaluationWindow(new Date("2026-11-26T21:00:00Z")), null);
  assert.equal(evaluationWindow(new Date("2026-12-06T23:30:00Z")), null);
});

test("live signal generation cannot opt into evaluation on poll", () => {
  const config = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Outsiders test test@example.test",
    EVAL_ON_POLL: "true",
  });
  assert.equal(config.jobs.evalOnPoll, false);
});
