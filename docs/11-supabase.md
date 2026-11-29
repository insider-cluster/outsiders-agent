# Supabase Database

The app uses **SQLite in mock/test** and **Supabase Postgres in production**. The
backend is selected by `src/db-factory.ts`:

- `MOCK_MODE=true` → SQLite, offline demo and deterministic tests;
- `MOCK_MODE=false` + `DATABASE_URL` → Supabase Postgres;
- `MOCK_MODE=false` without `DATABASE_URL` → local SQLite (legacy behavior).

## Why Postgres

A Sprite keeps its filesystem between pauses, so SQLite survives restarts. It is
still tied to that single machine, while several processes cannot share the same
file safely. With Supabase Postgres the database is managed, persistent and
reachable from multiple processes.

This solves the storage and sharing problem, but **not** duplicate polling: two
agent instances would still perform two EDGAR polls. For multiple instances you
need a distributed lock (for example a Postgres advisory lock) or a single
poller.

## Project and schema

Current deployment:

```text
region:   eu-west-1
schema:   outsiders_agent
role:     outsiders_agent (dedicated login role)
host:     aws-0-eu-west-1.pooler.supabase.com:6543
database: postgres
```

The deployment does not use the service role key. The login role can create
objects only in `outsiders_agent` and has no `CREATE` privilege on `public`, so
it cannot modify tables owned by other schemas.

The tables are created idempotently at startup by `src/db-pg.ts`:

```text
purchases, signals, seen_filings, deliveries, evals,
correlation_state, app_state, candidates, news_items,
agent_decisions, weights, weight_history, feedback_applied
```

## Connection

The string lives in the Sprite's `.env`, with `600` permissions:

```env
DATABASE_URL=postgresql://outsiders_agent.<project-ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:6543/postgres
```

Edit it on the Sprite:

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && chmod 600 .env'
sprite file edit outsiders-agent:/home/sprite/outsiders-agent/.env
```

The Supabase pooler uses transaction mode. The client sets
`search_path=outsiders_agent,public` in the connection options, so queries can
use unqualified names. Alternatively you can qualify the tables as
`outsiders_agent.candidates`.

## Code

| File | Role |
|---|---|
| `src/db.ts` | synchronous SQLite backend, used by mock and tests |
| `src/db-pg.ts` | asynchronous Postgres backend with `pg` |
| `src/db-interface.ts` | shared `AgentDb` contract |
| `src/db-factory.ts` | SQLite/Postgres selection |

The queries are the same for both backends; `db-pg.ts` translates the `?` placeholders
into `$1..$n` and uses `ON CONFLICT` for idempotency. Transactions use a
dedicated client from the pool.

## Data migration

Production already runs on Supabase Postgres. A legacy SQLite database can be
migrated if needed:

1. export the rows with `sqlite3 data/outsiders.db ".dump"`;
2. import them into the Postgres tables respecting the primary keys;
3. verify `seen_filings`, `deliveries`, `evals` and `candidates`;
4. do not copy `deliveries` if you want to avoid inherited Telegram dedupe.

## Sprites Supabase connector

The Sprites **Supabase Database** connector exposes the PostgREST REST API. This
app does not use it: it needs direct SQL transactions, a schema-scoped login role
and the same queries in mock and production. It connects with `pg` instead.

## Limitations

- The pooler in transaction mode does not keep session state between queries; the
  `search_path` is set on every connection.
- The tables are TEXT/INTEGER/DOUBLE PRECISION, not advanced Postgres types.
- There are no numbered migrations: the schema is idempotent but not versioned.
- TLS to the pooler is encrypted, but certificate validation is disabled
  (`rejectUnauthorized: false`).
- The automated tests use SQLite; the Postgres backend must be verified with an
  integration test before deploy.
- The `outsiders_agent` role must not have access to other schemas.
