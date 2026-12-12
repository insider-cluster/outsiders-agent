# Spring Boot runtime

The runnable JAR contains the HTTP server, status and admin pages, live and
historical EDGAR ingestion, rules and agent decisions, the Telegram outbox and
commands, and evaluations and feedback. It runs without Node. The TypeScript
implementation remains a parity reference and a rollback option.
See the [architecture review](ARCHITECTURE.md) for transaction boundaries and
open risks.

## Build and run

Use Java 25, Maven, and PostgreSQL. The application uses Spring Boot 4.2.0.
Set `DATABASE_URL` in `.env` or the environment, or use `SPRING_DATASOURCE_URL`,
`SPRING_DATASOURCE_USERNAME`, and `SPRING_DATASOURCE_PASSWORD`. Spring Boot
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

Reflection/reachability metadata for the manually serialized records
(Jackson), Liquibase's XML changelog handling, and classpath resources
(`agent-schema`/`db/changelog`, `site/`, `ui/`) lives in
`src/main/resources/native-image/reflection-config.json` (passed explicitly
via `-H:ReflectionConfigurationFiles`) and
`src/main/resources/META-INF/native-image/org.outsiders/outsiders-agent/reachability-metadata.json`.
When you add a record that Jackson serializes manually, register it in both
files (`allRecordComponents` plus its accessor methods).

Measured against the JVM jar on the same host/database, the native binary
starts in ~0.3–0.5 s (JVM: ~8 s), idles at ~120–150 MB RSS (JVM: ~260 MB), and
serves health checks at higher throughput; native compilation takes
~10 minutes and needs several GB of RAM.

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
