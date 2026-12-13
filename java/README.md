# Spring Boot runtime

The runnable JAR contains the HTTP server, status and admin pages, live and
historical EDGAR ingestion, rules and agent decisions, the Telegram outbox and
commands, and evaluations and feedback. It runs without Node. The TypeScript
implementation remains a parity reference and a rollback option.
See the [architecture review](ARCHITECTURE.md) for transaction boundaries and
open risks.

## Build and run

Use Java 25, Maven, and PostgreSQL. The application uses Spring Boot 4.2.0.
Use `SPRING_DATASOURCE_URL` (a JDBC URL), `SPRING_DATASOURCE_USERNAME`, and
`SPRING_DATASOURCE_PASSWORD`, or set `DATABASE_URL` to a PostgreSQL URI in
`.env` or the environment. A Spring JDBC URL takes precedence. Spring Boot
starts the full read/write agent, including migrations, admin endpoints,
and configured jobs. The default schema is `outsiders_agent`;
`OUTSIDERS_SCHEMA` overrides it. The writer requires `SEC_USER_AGENT` and starts
with an empty schema on a fresh install. It initializes or upgrades the schema
with the Liquibase changelog in `db/changelog/`. The baseline changeset is
idempotent and also mirrors versions 1–6 in `schema_migrations` for the
TypeScript runtime. A fresh schema requires a role that can create
schemas; an existing schema requires access to its tables and sequences.

```bash
mvn -f java/pom.xml package
java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar
```

The server automatically loads `.env` from the working directory if present.
Use plain `KEY=value` entries without quotes or `export`. Environment variables
take precedence. See `.env.example` for the settings and defaults.

The server reads production settings such as `POLL_SECRET`, `ADMIN_PASSWORD`,
`SEC_USER_AGENT`, `SCHEDULER_ENABLED`, and provider credentials from the service
environment. The HTTP port comes from `PORT` (default `3000`). The existing cron
clients can post to `/api/poll` and `/api/eval` with their existing headers.
The former `/internal/poll` and `/internal/eval` aliases are retired.

Spring Security protects the admin console with HTTP Basic. For admin writes,
the bundled UI sends the `XSRF-TOKEN` cookie and its value in `X-XSRF-TOKEN`.
An API client should first fetch `/admin/info` with its admin credentials to
obtain the cookie. Cron clients and the Telegram webhook use their own secrets.

Use `/actuator/health` for a lightweight database and application health probe.
`/healthz` also gathers the dashboard counters, job history and provider status.

## Native image (GraalVM)

The service also builds as a GraalVM native binary (no JVM needed at runtime).
It requires GraalVM 25 (`native-image` on `PATH`) and Maven.

```bash
mvn -f java/pom.xml -Pnative package
# binary: java/target/outsiders-agent (keep libjvm.so and
# libmanagement_ext.so from the same directory next to it)
java/target/outsiders-agent
```

The binary is dynamically linked against glibc (2.34+) — it is not a static
executable. The multi-stage `Dockerfile.native` builds it in the GraalVM
builder image and runs it on Debian bookworm-slim:

```bash
docker build -f java/Dockerfile.native -t outsiders-agent .
docker run --rm --env-file .env outsiders-agent
```

Spring AOT generates reflection hints for typed controller parameters and
responses. For values serialized manually, use `@RegisterReflectionForBinding`
at the code that owns the binding. GraalVM Native Build Tools supplies the
dependency reachability metadata. Resource patterns for the changelog, public
assets and UI are configured in `pom.xml`.

## Verify parity

Run the Java tests with `mvn -f java/pom.xml test`. The migration tests run
when `TEST_DATABASE_URL` is set; the other tests need no database or provider
credentials.

With `TEST_DATABASE_URL` set to a disposable PostgreSQL database, run from the
repository root:

```bash
mvn -f java/pom.xml package
node java/verify-parity.ts
node java/verify-runtime.ts
```

To run the same runtime checks against a native build, use
`TEST_NATIVE_BINARY=java/target/outsiders-agent node java/verify-runtime.ts`.
This exercises native reflection for validation, Liquibase, job snapshots
and the admin API, including a restart.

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
