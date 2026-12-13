import assert from "node:assert/strict";
import { test } from "node:test";

import { createLogger } from "../src/logger.ts";
import { runAgentDemo } from "../src/demo-agent.ts";
import { openTestDb } from "./helpers.ts";

test("agent demo exercises triage, news, decisions and weights end to end", async () => {
  const run = await runAgentDemo({
    db: await openTestDb(),
    logger: createLogger("error"),
    now: new Date("2026-11-24T15:00:00.000Z"),
  });
  try {
    const { result } = run;
    assert.equal(result.candidates.length, 5);
    assert.equal(result.triage.considered, 5);
    assert.equal(result.triage.selected, 4);
    assert.equal(result.triage.rejected, 1);
    assert.equal(result.triage.fallback, false);

    const outcomes = result.triage.outcomes;
    assert.equal(outcomes.filter((item) => item.selected === false).length, 1);
    assert.equal(outcomes.filter((item) => item.signalStatus === "alert").length, 1);
    assert.ok(outcomes.filter((item) => item.signalStatus === "watchlist").length >= 1);
    assert.equal(outcomes.filter((item) => item.signalStatus === "silence").length, 1);
    assert.ok(outcomes.every((item) => item.queries.length <= 3));

    const statuses = result.signals.map((signal) => signal.status);
    assert.ok(statuses.includes("alert"));
    assert.ok(statuses.includes("watchlist"));
    assert.ok(result.decisions.some((item) => item.stage === "final" && item.action === "alert"));
    assert.ok(result.decisions.some((item) => item.stage === "news"));

    assert.equal(result.feedback.applied, 2);
    const cluster = result.weightsAfter.find((row) => row.code === "cluster");
    const single = result.weightsAfter.find((row) => row.code === "single_big");
    assert.ok(cluster && cluster.value > 1);
    assert.ok(single && single.value < 1);

    const alertOutcome = outcomes.find((item) => item.signalStatus === "alert");
    assert.ok(alertOutcome);
    const alertCandidate = await run.db.getCandidate(alertOutcome.eventId);
    assert.ok(alertCandidate);
    const clusterState = await run.db.getState(
      `cluster:cik:${alertCandidate.event.issuer_cik}`,
    );
    assert.ok(clusterState);
    assert.equal(clusterState.lastEventId, alertOutcome.eventId);

    const silenceOutcome = outcomes.find((item) => item.signalStatus === "silence");
    assert.ok(silenceOutcome);
    const silenceCandidate = await run.db.getCandidate(silenceOutcome.eventId);
    assert.ok(silenceCandidate);
    const singleState = await run.db.getState(
      `single:cik:${silenceCandidate.event.issuer_cik}:` +
        `${silenceCandidate.event.members[0]?.ownerCik ?? ""}`,
    );
    assert.ok(singleState);
    assert.equal(singleState.lastEventId, silenceOutcome.eventId);
  } finally {
    await run.db.close();
  }
});

test("agent demo second round produces no duplicates", async () => {
  const run = await runAgentDemo({
    db: await openTestDb(),
    logger: createLogger("error"),
    now: new Date("2026-11-24T15:00:00.000Z"),
  });
  try {
    const second = run.result.secondRound;
    assert.equal(second.duplicateInsert, false);
    assert.equal(second.pending, 0);
    assert.equal(second.triageSelected, 0);
    assert.equal(second.before, second.after);
    assert.equal(second.decisionsBefore, second.decisionsAfter);
  } finally {
    await run.db.close();
  }
});
