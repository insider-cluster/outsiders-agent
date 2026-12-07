# PostgreSQL and Supabase

`DATABASE_URL` is required in both mock and live mode. Production uses the
`outsiders_agent` schema on Supabase. Give the application's database login ownership of that
schema (or the privileges required to run its migrations), without granting
access to unrelated application schemas. Provision it before starting the live
service. A Sprite pause or checkpoint does not include the database.

## Development and CI

Mock server runs create and use `outsiders_mock`. The role must be able to
create that schema when it does not exist. CLI demos create temporary schemas
and remove their own schema at exit. The integration tests use
`TEST_DATABASE_URL` to create one disposable schema per test; pass a local
or CI test database, never the deployed database. `npm run smoke` also uses
`TEST_DATABASE_URL` to launch the mock server.

## Connection and migrations

Keep the connection string in the environment or the deployment's secret store.
PostgreSQL verifies TLS by default; use `sslmode=disable` only for a trusted
local PostgreSQL server that does not offer TLS. If your provider uses a private
CA, supply its CA certificate through your PostgreSQL client settings.

The application uses `pg` directly, rather than the Supabase PostgREST
connector. It sets the schema search path at connection time. Multi-step
writes use an explicit transaction on a checked-out client.

On startup, `src/db-pg.ts` acquires a transaction-scoped migration lock, then
applies any missing numbered migrations. Version 1 baselines existing schemas
without rewriting rows; later versions add durable publication and intake
state. Keep a PostgreSQL backup before a production schema change. Startup never
deletes legacy tables or re-enqueues existing alerts.

## Work ownership

Run one writer process per live schema. PostgreSQL protects atomic candidate
finalization and delivery claims; the poll, evaluation and historical job
admission slot is process-local. If Telegram accepts a request before the
worker saves the receipt, a subsequent attempt can still send a duplicate.
Known successful chunks are skipped on retry.
