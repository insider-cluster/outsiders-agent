import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/logger.ts";
import { SignalBus } from "../src/bus.ts";
import { createConnectors } from "../src/connectors/base.ts";
import { createLlm } from "../src/agent/llm.ts";
import { AgentLoop } from "../src/agent/loop.ts";
import { parseForm4 } from "../src/edgar/form4.ts";
import { demoDataset } from "../src/mock/seed.ts";
import { makeSignal, openTestDb } from "./helpers.ts";

function rollinsFiling(indirect: boolean) {
  const owner = indirect ? "R. Randall Rollins Voting Trust" : "LOR INC";
  const [purchase] = parseForm4(`
    <ownershipDocument>
      <issuer>
        <issuerCik>0000084839</issuerCik><issuerTradingSymbol>ROL</issuerTradingSymbol>
      </issuer>
      <reportingOwner><reportingOwnerId>
        <rptOwnerCik>${indirect ? "0001820515" : "0001212243"}</rptOwnerCik>
        <rptOwnerName>${owner}</rptOwnerName>
      </reportingOwnerId></reportingOwner>
      <nonDerivativeTable><nonDerivativeTransaction>
        <securityTitle><value>Rollins, Inc. Common Stock, $1 Par Value</value></securityTitle>
        <transactionDate><value>2026-10-29</value></transactionDate>
        <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
        <transactionAmounts>
          <transactionShares><value>1444402</value></transactionShares>
          <transactionPricePerShare><value>34.5864</value></transactionPricePerShare>
          <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
        </transactionAmounts>
        <postTransactionAmounts>
          <sharesOwnedFollowingTransaction><value>146728468</value></sharesOwnedFollowingTransaction>
        </postTransactionAmounts>
        <ownershipNature>
          <directOrIndirectOwnership><value>${indirect ? "I" : "D"}</value></directOrIndirectOwnership>
          ${indirect ? "<natureOfOwnership><value>Held indirectly through LOR, Inc.</value></natureOfOwnership>" : ""}
        </ownershipNature>
      </nonDerivativeTransaction></nonDerivativeTable>
    </ownershipDocument>
  `, { accession: `0001104659-26-12150${indirect ? "3" : "2"}` });
  assert.ok(purchase);
  return purchase;
}

test("ROL direct and indirect Forms 4 produce one single-purchase alert", async () => {
  const direct = rollinsFiling(false);
  const indirect = rollinsFiling(true);
  assert.equal(indirect.ownership?.nature, "Held indirectly through LOR, Inc.");
  const config = loadConfig({ MOCK_MODE: "true", AGENT_ENABLED: "false" });
  const logger = createLogger("error");

  for (const scenario of ["same batch", "direct first", "indirect first", "legacy replay"]) {
    const db = await openTestDb();
    try {
      const connectors = createConnectors({ config, db, logger });
      const llm = createLlm(config, logger);
      const loop = new AgentLoop({ config, db, connectors, llm, logger, bus: new SignalBus() });
      if (scenario === "direct first") await loop.processPurchases([direct], { synthetic: true });
      if (scenario === "indirect first") await loop.processPurchases([indirect], { synthetic: true });
      if (scenario === "legacy replay") {
        const { ownership: _indirectOwnership, ...legacyIndirect } = indirect;
        const { ownership: _directOwnership, ...legacyDirect } = direct;
        await db.insertPurchases([legacyIndirect, legacyDirect]);
      }
      await loop.processPurchases([indirect, direct], { synthetic: true });
      const signals = await db.listSignals(10);
      assert.equal(signals.length, 1, scenario);
      assert.equal(signals[0]?.kind, "single_usa", scenario);
      assert.equal(signals[0]?.insider_count, 1, scenario);
      assert.equal(signals[0]?.total_value, 49_956_665.33, scenario);
      const stored = await db.allPurchasesForIssuer(direct.issuerCik);
      assert.deepEqual(stored.map((purchase) => purchase.ownership?.type), ["D", "I"], scenario);
    } finally {
      await db.close();
    }
  }
});

test("AGENT_ENABLED=false keeps the legacy immediate alert behaviour", async () => {
  const config = loadConfig({
    MOCK_MODE: "true",
    LOG_LEVEL: "error",
    AGENT_ENABLED: "false",
  });
  const logger = createLogger("error");
  const db = await openTestDb();
  try {
    const bus = new SignalBus();
    const connectors = createConnectors({ config, db, logger });
    const llm = createLlm(config, logger);
    const loop = new AgentLoop({ config, db, connectors, llm, bus, logger, edgar: null });
    const dataset = demoDataset(new Date("2026-11-24T15:00:00.000Z"));
    await db.insertPurchases(dataset.all);

    const summary = await loop.processPurchases([dataset.latestCluster, dataset.single], {
      synthetic: true,
    });
    assert.equal(summary.newSignals, 2);
    assert.equal(summary.newCandidates, 0);
    assert.equal(summary.delivered, 2);
    assert.equal(summary.triaged, 0);
    assert.equal(summary.evaluated, 6);

    const signals = await db.listSignals(10);
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.status === "alert"));
    assert.ok(signals.every((signal) => signal.delivered === true));
    for (const signal of signals) {
      assert.equal((await db.evalsForEvent(signal.event_id)).length, 3);
    }
    assert.equal((await db.pendingCandidates(10)).length, 0);
    const candidates = await db.listCandidates(undefined, 10);
    assert.equal(candidates.length, 2);
    assert.ok(candidates.every((candidate) => candidate.status === "alert"));

    const watchlist = makeSignal({
      filing_date: "2026-11-18", insider_count: 1, kind: "single_usa",
    });
    const eligibleCluster = makeSignal({ filing_date: "2026-11-19", insider_count: 3 });
    await db.insertSignal(watchlist, false, "watchlist");
    await db.insertSignal(eligibleCluster);

    assert.equal(await loop.evaluateRecent(1), 3);
    assert.equal((await db.evalsForEvent(watchlist.event_id)).length, 3);
    assert.equal((await db.evalsForEvent(eligibleCluster.event_id)).length, 0);
    assert.equal(await loop.evaluateRecent(1), 3);
    assert.equal((await db.evalsForEvent(eligibleCluster.event_id)).length, 3);
  } finally {
    await db.close();
  }
});

test("agent configuration defaults are safe and mock-aware", () => {
  const mock = loadConfig({});
  assert.equal(mock.agent.enabled, true);
  assert.equal(mock.agent.triageTopK, 5);
  assert.equal(mock.agent.triageMaxCandidates, 20);
  assert.equal(mock.agent.minScore, 45);
  assert.equal(mock.agent.alertMinConfidence, 65);
  assert.equal(mock.agent.watchlistMinConfidence, 40);
  assert.equal(mock.agent.feedbackEnabled, true);
  assert.equal(mock.agent.feedbackHorizon, 20);
  assert.equal(mock.agent.feedbackMinSamples, 1);
  assert.equal(mock.agent.learningRate, 0.05);
  assert.equal(mock.agent.weightMin, 0.5);
  assert.equal(mock.agent.weightMax, 2);
  assert.equal(mock.jobs.schedulerEnabled, true);
  assert.equal(mock.jobs.evalOnPoll, true);
  assert.equal(mock.jobs.pollSecret, "");
  assert.equal(mock.jobs.publicBaseUrl, "");
  assert.equal(mock.jobs.edgarMaxDocumentsPerPoll, 100);
  assert.equal(mock.jobs.edgarMaxPages, 10);
  assert.equal(mock.jobs.evalBatchSize, 50);
  assert.equal(mock.telegram.webhookSecret, "");
  assert.equal(mock.telegram.webhookUrl, "");
  assert.equal(
    loadConfig({ AGENT_FEEDBACK_MIN_SAMPLES: "" }).agent.feedbackMinSamples,
    1,
    "an empty value keeps the mock default",
  );

  const real = loadConfig({
    MOCK_MODE: "false",
    SEC_USER_AGENT: "Test Agent test@example.com",
    AGENT_ENABLED: "false",
    SCHEDULER_ENABLED: "false",
    EVAL_ON_POLL: "false",
    POLL_SECRET: "poll-secret",
    PUBLIC_BASE_URL: "https://example.test",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    TELEGRAM_WEBHOOK_URL: "https://example.test/telegram/webhook",
    EDGAR_MAX_DOCUMENTS_PER_POLL: "200",
    EDGAR_MAX_PAGES: "4",
    EVAL_BATCH_SIZE: "25",
  });
  assert.equal(real.agent.enabled, false);
  assert.equal(real.agent.feedbackMinSamples, 5);
  assert.equal(real.jobs.schedulerEnabled, false);
  assert.equal(real.jobs.evalOnPoll, false);
  assert.equal(real.jobs.pollSecret, "poll-secret");
  assert.equal(real.jobs.publicBaseUrl, "https://example.test");
  assert.equal(real.jobs.edgarMaxDocumentsPerPoll, 200);
  assert.equal(real.jobs.edgarMaxPages, 4);
  assert.equal(real.jobs.evalBatchSize, 25);
  assert.equal(real.telegram.webhookSecret, "webhook-secret");
  assert.equal(real.telegram.webhookUrl, "https://example.test/telegram/webhook");
});
