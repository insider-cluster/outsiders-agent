# Supabase Database

The app uses **SQLite in mock/test** and **Supabase Postgres in production**. The
backend is selected by `src/db-factory.ts`:

- `MOCK_MODE=true` → SQLite, offline demo and deterministic tests;
- `MOCK_MODE=false` + `DATABASE_URL` → Supabase Postgres;
- `MOCK_MODE=false` without `DATABASE_URL` → local SQLite (legacy behavior).

## Why Postgres

SQLite on Fly requires a single machine and a persistent volume. With Supabase
Postgres the database is managed, persistent and reachable from multiple processes.
This solves the volume problem, but **not** duplicate polling: two
agent instances would still perform two EDGAR polls. For multiple instances you need a
distributed lock (for example a Postgres advisory lock) or a single poller.

## Project and schema

Current configuration:

```text
project:  promemoria (eu-west-1)
schema:   outsiders_agent
role:     outsiders_agent
host:     aws-0-eu-west-1.pooler.supabase.com:6543
database: postgres
```

The role is limited to the `outsiders_agent` schema. It does not use the service role key
and does not touch the `public` schema or the tables of other projects.

The tables are created idempotently at startup by `src/db-pg.ts`:

```text
purchases, signals, seen_filings, deliveries, evals,
correlation_state, candidates, news_items, agent_decisions,
weights, weight_history, feedback_applied
```

## Connection

The string goes in the Fly secret `/ .env`:

```env
DATABASE_URL=postgresql://outsiders_agent.<project-ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:6543/postgres
```

On Fly:

```bash
fly secrets set DATABASE_URL="postgresql://..." -a outsiders-agent
```

The Supabase pooler uses transaction mode. The role has
`search_path=outsiders_agent,public`, so queries can use unqualified names.
Alternatively you can qualify the tables as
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

As of the date of this document production was still on ephemeral SQLite,
so there is no history to import. If in the future you need to migrate a
SQLite database:

1. export the rows with `sqlite3 data/outsiders.db ".dump"`;
2. import them into the Postgres tables respecting the primary keys;
3. verify `seen_filings`, `deliveries`, `evals` and `candidates`;
4. do not copy `deliveries` if you want to avoid inherited Telegram dedupe.

## Sprites Supabase connector

The Sprites **Supabase Database** connector exposes the PostgREST REST API and
requires the call to come from a Sprite (Fly identity). This app runs on
a Fly machine, not on a Sprite, so it cannot use it. That is why the
backend uses Postgres directly with `pg`.

## Limitations

- The pooler in transaction mode does not keep session state between queries; the
  `search_path` is set at role level.
- The tables are TEXT/INTEGER/DOUBLE PRECISION, not advanced Postgres types.
- There are no numbered migrations: the schema is idempotent but not versioned.
- The automated tests use SQLite; the Postgres backend must be verified with an integration
  test before deploy.
- The `outsiders_agent` role must not have access to other schemas.
