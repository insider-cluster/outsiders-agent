# Java runtime architecture review

## Design

Keep the application as a single Spring Boot deployable. Polls, historical
capture, and evaluations share a process-local job slot. PostgreSQL stores the
state needed to resume work. The public API, admin console, cron client, and
Telegram do not need a separate job service at the current deployment scale.

```text
HTTP / scheduler / Telegram commands
                 |
              AgentJobs
                 |
       AgentWorkflow / HistoricalCapture
                 |
 EDGAR -> staged filing -> FilingProcessor -> candidates
                                               |
                                  CandidatePipeline
                                  /       |        \
                             research   signals   outbox -> Telegram
                                          |
                                   evaluation / feedback
```

- [`rules/DetectionRules.java`](src/main/java/org/outsiders/agent/rules/DetectionRules.java)
  evaluates normalized purchases without I/O. Historical comparisons use the
  same rules in a read-only `REPEATABLE READ` transaction.
- [`storage/`](src/main/java/org/outsiders/agent/storage/) uses Spring JDBC
  for purchase history and PostgreSQL-specific operations:
  idempotent inserts, JSONB, row locks, and outbox claims with `SKIP LOCKED`.
- [`runtime/FilingProcessor.java`](src/main/java/org/outsiders/agent/runtime/FilingProcessor.java)
  commits purchases, candidate creation, and the filing's `seen_filings`
  marker together.
  [`runtime/AgentStore.java`](src/main/java/org/outsiders/agent/runtime/AgentStore.java)
  commits the final candidate state, audit, signal, and outbox entry together.
  A Telegram failure therefore does not roll back the signal itself.
- The schema and stored payloads remain readable by the TypeScript runtime
  during the migration. Liquibase owns schema changes through
  `db/changelog/db.changelog-master.xml`; the baseline changeset is idempotent
  (`IF NOT EXISTS`) so it also runs once, safely, on a schema created by the
  TypeScript runtime, and it mirrors versions 1–6 in `schema_migrations`.
  Integration tests use a real PostgreSQL server to verify this boundary.
- Spring Boot binds deployment settings to validated `AgentSettings` records.
  The `agent` section alone contains the public scoring thresholds. Provider
  credentials and admin settings are never part of this view.
- Spring manages the polling schedule, SSE heartbeats and the job executor.
  `AgentJobs` owns the single job slot and restores a versioned snapshot after
  Liquibase finishes. `AgentStatus` supplies dashboard data independently of
  the Actuator health probe.

## Findings

| Priority | Finding | Follow-up |
| --- | --- | --- |
| High | **One writer per schema is an operational constraint.** The job slot in [`AgentJobs`](src/main/java/org/outsiders/agent/runtime/AgentJobs.java) is per JVM. Liquibase locks protect migrations only. Concurrent deployments can race on checkpoints and correlation state. | Before enabling multiple writers, add a PostgreSQL-backed job lease and test with two processes. |
| Medium | **Price lookup still runs inside a filing transaction.** [`FilingProcessor`](src/main/java/org/outsiders/agent/runtime/FilingProcessor.java) can hold a connection and a filing lock while waiting for Yahoo. The shared price-state monitor previously also blocked `/healthz` during that wait; it is now released before HTTP and covered by a regression test. | Prepare enrichment outside the write transaction, then recheck filing and correlation state before committing. Prefer observably short transactions to increasing the connection pool. |
| Medium | **Telegram retry is fragment-level, not exactly-once.** [`TelegramDelivery`](src/main/java/org/outsiders/agent/runtime/TelegramDelivery.java) can receive a successful response before committing the fragment status. A crash in that interval can resend the fragment after the lease expires. | Keep the existing outbox and record ambiguous outcomes separately from known failures if operators need to review them. Do not advertise exactly-once delivery. |
| Medium | **`runtime` combines coordination, providers, HTTP, and persistence.** The transaction boundaries are visible, but [`AgentStore`](src/main/java/org/outsiders/agent/runtime/AgentStore.java) is shared by unrelated workflows. | When changing these paths, separate filing, candidate, and outbox persistence by workflow. Keep the candidate/signal/outbox transaction together. |

## Verification

- `mvn -f java/pom.xml test` runs JUnit tests for detection, Form 4 parsing,
  Telegram formatting, NYSE scheduling, and price enrichment concurrency.
- `java/verify-parity.ts` compares HTTP responses and test fixtures with TypeScript.
- `java/verify-runtime.ts` checks schema creation, restart recovery, staged
  filings, and Telegram retries on PostgreSQL with local provider stubs.

These checks cover local behavior; production provider integration and
deployment cutover are separate from the test suite.
