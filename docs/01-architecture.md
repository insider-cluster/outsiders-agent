# Architecture

## Goal

Outsiders Agent is a personal agent that turns SEC Form 4 filings into readable
and measurable signals. It has to live on a Sprite, therefore on a persistent but
not always-on Linux machine, and it must be demonstrable without credentials.

Two requirements guide the architecture:

- **a single process**: HTTP server, agent loop and scheduler share the same
  Node 24 runtime and the same PostgreSQL adapter in mock and production;
- **controlled degradation**: every external dependency is optional and has an
  explicit state, visible in `/healthz`.

## Overview

```text
                    ┌─────────────────────────────────────┐
                    │            Node 24 process          │
                    │                                     │
 SEC EDGAR ───────▶ │ edgar/client.ts                     │
 (Atom + index)     │      │                              │
                    │      ▼                              │
                    │ edgar/form4.ts                      │
                    │      │                              │
                    │      ▼                              │
                    │ rules/cluster.ts ──▶ candidates        │
                    │      │                    │             │
                    │      ▼                    ▼             │
                    │ agent/loop.ts ──▶ agent/triage.ts       │
                    │   │       │            │                │
                    │   │       │            ▼                │
                    │   │       │      agent/news.ts          │
                    │   │       │       (Exa + LLM)           │
                    │   │       │            │                │
                    │   │       │            ▼                │
                    │   │       │      agent/decision.ts      │
                    │   │       │            │                │
                    │   │       └──▶ Telegram (alerts only)   │
                    │   └──────────────▶ Pinecone             │
                    │      │                                  │
                    │      ▼                                  │
                    │ eval/returns.ts ──▶ agent/weights.ts    │
                    │      │                                  │
                    │      ▼                                  │
                    │ Hono: /, /admin, /healthz, /api/*, SSE  │
                    └─────────────────────────────────────┘
                                      │
                                      ▼
                              https://<sprite-url>
```

## Modules

| Module | Responsibility |
|---|---|
| `main.ts` | composition: config, database, connectors, server, scheduler, shutdown |
| `config.ts` | environment reading and validation with Zod |
| `server.ts` | Hono app, JSON API, status page, admin console, SSE, `node:http` adapter |
| `db-pg.ts` | Supabase Postgres schema and queries with `pg` |
| `db-factory.ts` | PostgreSQL initialization and mock/live schema selection |
| `db-interface.ts`, `db-records.ts` | storage contracts and shared records |
| `edgar/client.ts` | Atom feed, daily index, rate limit, retry |
| `edgar/form4.ts` | Form 4 XML parsing and normalization |
| `rules/cluster.ts` | deterministic rules, score, `event_id` |
| `agent/loop.ts` | pipeline, retry, scheduler, evaluations |
| `agent/triage.ts` | candidate triage and decision orchestration |
| `agent/news.ts` | query planning, news filtering and keyword fallback |
| `agent/decision.ts` | alert/watchlist/silence, confidence guard |
| `agent/weights.ts` | reason code weights and returns feedback |
| `agent/llm.ts` | OpenAI-compatible, Ollama and mock client, validated JSON |
| `agent/prompt.ts` | system and user prompt |
| `connectors/*` | external capabilities with `ready`, `mock`, `disabled` state |
| `eval/returns.ts` | 20-, 40- and 60-trading-day returns against SPY |
| `mock/seed.ts` | two fictional scenarios for `npm run demo` |
| `demo-agent.ts` | offline demo of the decision flow |

## Lifecycle

1. `loadConfig()` validates the environment. If `MOCK_MODE=false` and a valid SEC
   User-Agent is missing, the process exits before opening the database.
2. PostgreSQL is opened using `DATABASE_URL`. Numbered migrations run under a
   transaction-scoped lock before the app serves requests.
3. The connectors are built. Each one logs a line with the reason why it is
   active or disabled.
4. In mock mode, if the database is empty, `seedDemo()` inserts the fixtures and
   goes through the real loop: candidates, triage with mock LLM, news, decision,
   simulated delivery. This way `/api/signals` and `/api/decisions` are populated
   before the HTTP port is opened.
5. The server starts on `0.0.0.0:PORT`.
6. In real mode the EDGAR scheduler starts, unless `SCHEDULER_ENABLED=false` as on
   the Sprite, where the poll comes from the external Fly machine. In mock mode it
   stays off.
7. On `SIGINT` or `SIGTERM`, scheduler and server stop, then the database is
   closed.

## Data model

| Table | Content |
|---|---|
| `purchases` | normalized Form 4 rows, needed for the windows |
| `signals` | signal JSON payload, plus columns for querying and ordering |
| `seen_filings` | dedupe by accession, at document level |
| `deliveries` | per-chunk Telegram state, so a retry resumes |
| `evals` | return per horizon and event |
| `correlation_state` | last count, expiry and last event per key |
| `candidates` | persistent candidates with score and triage state |
| `news_items` | selected news, dedupe per event and URL |
| `agent_decisions` | audit per stage: triage, news, final |
| `weights` | weight, samples and update per reason code |
| `weight_history` | history of every weight update |
| `feedback_applied` | `(event_id, horizon)` pairs already applied |
| `app_state` | persisted backfill progress and other small JSON state |

`purchases` was not in the track's minimal list, but it is essential to reproduce
the correlator semantics: a cluster is computed over all the transactions in the
window, not only over the batch just downloaded.

Production uses Supabase PostgreSQL (`src/db-pg.ts`); mock server runs use a
separate schema and tests open temporary schemas. The detail is in
[`11-supabase.md`](11-supabase.md).

The indexes cover the real queries: issuer and date for the window, owner for the
"first purchase in 12 months", generation date for the signal list.

## Idempotency

The agent can be restarted at any time. The protections are:

- **seen accessions**: a document already processed is not re-analyzed;
- **deterministic `event_id`**: the same cluster produces the same hash;
- **`ON CONFLICT DO NOTHING`** on `candidates` and `signals`: a retry does not create duplicates;
- **candidate state**: `rejected`, `alert`, `watchlist` and `silence` are
  terminal and the same `event_id` is not proposed again;
- **correlation state**: updated only on the terminal decision;
- **transactional outbox and per-chunk receipts**: an alert persists intent
  before sending; future polls claim due work and skip acknowledged chunks;
- **`feedback_applied`**: the same `(event_id, horizon)` pair does not update the
  weights twice.

The cluster `event_id` is computed from ordered members, ticker and window. It
does not depend on the total, the accession or the execution time. A single
purchase uses ticker, owner and trade date.

## Why a single process

The Sprite is a persistent machine but it can be paused. A single process
simplifies:

- consistency between correlation state, signal and delivery;
- the deploy, one command and one log file;
- the demo, which requires no external database or broker;
- cost, because there are no always-on services.

The limit is that it does not scale horizontally. For the current volume, one
Form 4 every few minutes and one Telegram channel, it is not a problem. If the
product grew, the first step would be to separate the poller from the server and
run several readers against Postgres, not to add an orchestrator.

## Scheduler and concurrency

Production admission shares one process-local job slot across poll, evaluation
and historical capture. Run one writer per live schema. The loop also guards
direct calls. In mock mode the scheduler is disabled.

Live return evaluation runs separately from publication. The Fly Machine
triggers `/api/eval` three hours after the NYSE close. In real mode, trading
horizons are anchored to the triggering Form 4's filing date, not the date
the agent published the signal. No row is written until both instruments
have closes for the same entry and exit sessions.

## SSE and status page

`GET /api/events` is a `text/event-stream` stream handled with a native
`ReadableStream`, without additional dependencies. Every new signal is published
on the in-memory bus. A heartbeat every 15 seconds keeps the connection alive
through the Sprite proxy.

The status page is a single HTML file with inline CSS and JavaScript, no build
step and no framework. It reads `/healthz` and `/api/signals`, then listens to
SSE. Dynamic text is inserted with `textContent`, not with `innerHTML`.

## Mock mode and real mode

| Aspect | Mock | Real |
|---|---|---|
| External providers | none | EDGAR, prices, active connectors |
| Data | two deterministic scenarios | current Form 4s |
| LLM | deterministic fixtures, no network | if there is a connector or a base URL |
| Triage/decision | mock LLM or fallback | LLM with deterministic fallback |
| Telegram | simulated delivery | Bot API or gateway |
| Pinecone/Exa | no-op | only with connection id |
| Evaluations | synthetic series | Yahoo Finance |
| Scheduler | off | every `POLL_INTERVAL_SECONDS` |

The same pipeline is used in both cases. The mock is not a separate path: only
the sources and destinations change.

## Deploy

The Sprite runs `node --env-file-if-exists=.env dist/src/main.js` as a service.
All modes use PostgreSQL; the deployed Sprite uses Supabase through
`DATABASE_URL`. Secrets live in the Sprite's `.env`
and, for first-party providers, in the Sprites connectors. They never appear in
the repository or on the status page.

The step-by-step guide is in [`05-sprite-deploy.md`](05-sprite-deploy.md).
