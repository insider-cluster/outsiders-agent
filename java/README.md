# Spring Boot runtime

The runnable JAR contains the HTTP server, status and admin pages, live and
historical EDGAR ingestion, rules and agent decisions, the Telegram outbox and
commands, and evaluations and feedback. It runs without Node. The TypeScript
implementation remains a parity reference and a rollback option.
See the [architecture review](ARCHITECTURE.md) for transaction boundaries and
open risks.

## Build and run

Use Java 25, Maven, and PostgreSQL. The application uses Spring Boot 4.2.0.
Set `DATABASE_URL` in the environment, or use the Spring datasource variables
shown below. `serve` uses the `outsiders_agent` schema by default;
`OUTSIDERS_SCHEMA` overrides it. The writer requires `SEC_USER_AGENT` and starts
with an empty schema on a fresh install. It initializes or upgrades the schema
with the Liquibase changelog in `db/changelog/`. The baseline changeset is
idempotent and also mirrors versions 1–6 in `schema_migrations` for the
TypeScript runtime. A fresh schema requires a role that can create
schemas; an existing schema requires access to its tables and sequences.

```bash
mvn -f java/pom.xml package
java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar serve
```

`serve` reads production settings such as `POLL_SECRET`, `ADMIN_PASSWORD`,
`SEC_USER_AGENT`, `SCHEDULER_ENABLED`, and provider credentials from the service
environment. The HTTP port comes from `PORT` (default `3000`). The existing cron
clients can post to `/api/poll` and `/api/eval` with their existing headers.
An hourly evaluator with the JAR available can use `java -jar … scheduled-eval`
with `SPRITE_URL` and `POLL_SECRET`; it follows the same NYSE close windows and
session replay rules as the TypeScript cron client.

For a read-only comparison, configure a role with `USAGE` on the schema and
`SELECT` on `purchases`:

```bash
mvn -f java/pom.xml package
export SPRING_DATASOURCE_URL='jdbc:postgresql://<host>/<database>?sslmode=require'
export SPRING_DATASOURCE_USERNAME='<read-only role>'
export OUTSIDERS_SCHEMA=outsiders_agent
# Set SPRING_DATASOURCE_PASSWORD through your environment or secret manager.
java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar \
  compare-rulesets 2026-11-21 2026-11-23
```

Append a `RETURN_THROUGH` date to include 20-, 40-, and 60-session returns
against SPY. This makes market-data requests to Yahoo Finance (override with
`PRICE_API_URL`); omitting the date only reads PostgreSQL. Both modes emit the
same JSON format as `scripts/compare-rulesets.ts`.

### Public API

```bash
java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar serve-api
```

Use `serve` for the dashboard, admin console, and scheduled jobs. The
`serve-api` command is an API-only reader for signal, evaluation, decision, and
weight queries. It binds to loopback by default.

### EDGAR

Parse a local Form 4 submission or download one day's index and documents.
These commands emit JSON and do not require a database. `capture-day` uses
`SEC_USER_AGENT`, `EDGAR_MAX_RPS`, and `EDGAR_DOWNLOAD_CONCURRENCY`.

```bash
java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar \
  parse-form4 test/fixtures/purchase.xml 0001-26-000001 2026-11-20
SEC_USER_AGENT='Your Name name@example.com' \
  java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar capture-day 2026-11-20
```

## Verify parity

Run the Java tests with `mvn -f java/pom.xml test`. They need neither a
PostgreSQL server nor credentials. The price-enrichment test uses a local HTTP
stub.

With `TEST_DATABASE_URL` set to a disposable PostgreSQL database, run from the
repository root:

```bash
mvn -f java/pom.xml package
node java/verify-parity.ts
node java/verify-runtime.ts
```

The check seeds a temporary schema using the existing TypeScript adapter,
compares the rulesets and HTTP responses over those rows, and repeats the
ruleset comparison with returns from a local price stub. It compares Form 4
parser output on the repository fixtures and uses a local EDGAR stub to check
historical capture and `Retry-After` behavior.

The runtime verification starts the full Java service on a schema prepared by
TypeScript, processes a staged filing without refetching it, exercises LLM and
Telegram through local stubs, then restarts the service and verifies that only
the unsent Telegram chunk is retried. It also retries a failed historical filing
and confirms that a new schema starts empty. Both scripts require the repository's Node
dependencies (`npm ci`) and never need provider credentials.

## Production cutover and rollback

Run the writer against a separate copy of production PostgreSQL with the scheduler
disabled and Telegram/provider credentials omitted for the compatibility check.
Verify the status and admin pages, active ruleset, saved jobs, and pending
filings/outbox. At cutover, stop the TypeScript writer before starting Java with
the existing production schema and secrets. Check `/healthz`, the next scheduled
poll and evaluation, and pending delivery counts.

If a rollback is required, stop Java before restarting the previous TypeScript
service against the same schema. Keep the existing TypeScript artifact available
until the Java service has completed the production checks.
