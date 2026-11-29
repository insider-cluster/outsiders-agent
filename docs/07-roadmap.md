# Roadmap

The project is a complete scaffold in the mock path and connected in the real
path. This page separates what works, what is deliberately simplified and what
is missing.

## What really works

- Configuration validated with Zod and mock defaults.
- Form 4 parser with tests on purchase, sale, multiple filers, options and
  malformed input.
- Cluster and single purchase rules with tests on thresholds, deduplication and
  stability of the `event_id`.
- SQLite persistence with transactions, status, per-chunk deliveries and
  evaluations.
- Persistent candidates, triage with mock LLM or deterministic fallback, filtered
  Exa news, alert/watchlist/silence decision and per-stage audit.
- Reason code weights updated from realized returns, with clamp, minimum sample
  threshold and idempotency.
- Full pipeline in mock: rules, candidates, triage, queries, news, decision,
  simulated delivery, synthetic evaluation and feedback.
- Hono server with status page, health, API, SSE and clean shutdown.
- Sprites connectors with explicit status and degradation without exceptions.
- Smoke and demo scripts.

## Deliberately simplified

### EDGAR polling

`edgar/client.ts` reads the Atom feed and the daily index, but does not yet
implement:

- recovery of the last hours at startup;
- pagination beyond the first 100 filings;
- backfill of a range of days;
- handling of `4/A` documents as corrections;
- resumption from a persistent cursor.

It is enough to demonstrate the flow, not for continuous ingestion. The first
step is to save the last processed accession and add a recovery job.

### Pinecone

The embedding is a deterministic 64-dimension hash, not a semantic model. The
data plane path must be verified on the connector page. The code already handles
errors and timeouts without blocking delivery.

To do:

- use the connector's embedding model;
- create the index with the correct dimension;
- define a similarity metric and a minimum threshold;
- restrict results to signals of the same type and market;
- delete or archive old vectors.

### Exa

The agent uses Exa to run up to three planned queries and reads the title, URL,
date and snippet of the results. The news filter discards anything that does not
concern the ticker, the issuer or the insider. There is no content analysis,
sentiment, source verification or semantic deduplication between queries yet. It
is an enrichment, not proof: a relevant headline does not make the signal more
true.

### LLM

The model now has four roles: triage, query planning, news filter and final
decision, in addition to the explanation. Every response is JSON validated with
Zod, with one repair attempt and a timeout. If it is missing, the flow continues
with ranking, keyword match and deterministic thresholds.

There is not yet:

- an automated test that compares the quality of the decisions with a labeled
  dataset;
- a complete defense against prompt injection in news headlines;
- a daily cost limit;
- a multi-provider fallback;
- a formal confidence calibration.

The risk is contained because the prompt contains only structured data and
already selected headlines, and the model does not produce numbers or URLs, but
it must be treated as untrusted input.

### Price drop

The `DROP_PCT` rule now receives `change1m` from Yahoo Finance
(`src/market/prices.ts`): percentage change between the last close and the one
about 21 trading sessions earlier, in percentage points (for example `-18.4`).

The enrichment is conservative:

- per-request timeout (`PRICE_TIMEOUT_MS`, default 8s) and no exception
  propagated: if the price does not arrive, the signal exists anyway without the
  drop reason;
- the call is made only for purchases that already pass the rules, not for every
  filing;
- per-ticker cache (`PRICE_CACHE_TTL_SECONDS`) and a breaker after 5 consecutive
  errors with a 5-minute pause;
- can be disabled with `PRICE_ENRICH_ENABLED=false`.

Still to do: `marketCap` (the chart endpoint does not expose it) and a persistent
cache shared between poll and backfill.

### Evaluations

In mock a deterministic synthetic series is generated, labeled `synthetic`. In
real mode the public Yahoo Finance endpoint is used. There are no caches,
dedicated retries or dividend handling beyond the adjusted price.

To do:

- local cache of the series per ticker;
- retry with backoff and request limit;
- an `/api/evals/summary` endpoint;
- an aggregated view in the status page;
- a nightly job that updates only the missing horizons;
- handling of delisted or renamed tickers.

### Weights and feedback

The weights are heuristic: every reason code starts at 1.0 and moves based on
the realized excess return at 20 days, with `AGENT_LEARNING_RATE`, clamp
`0.5-2.0` and a minimum sample threshold before the weight changes the ranking.
`weight_history` makes every step inspectable and `feedback_applied` prevents
double application.

Known risks:

- **overfitting**: few samples can produce weights that chase noise;
- **eval latency**: at 20 trading days it takes weeks, so at the beginning the
  weights stay at 1.0;
- **selection**: only alerts and watchlists feed the feedback; silences have no
  counterfactual return;
- **non-causality**: a positive excess return does not prove that the reason was
  correct.

To do: walk-forward backtest, confidence calibration, separate weights per
signal type and a test that measures whether the weighted ranking beats the
deterministic one over a historical period.

### Telegram

The channel is a single one. There are no commands, per-ticker subscriptions,
threads or preferences. Direct delivery with a token is acceptable for a demo,
but for a product the Custom API connector or a relay is needed.

To do:

- webhook for the `/start`, `/stop`, `/watch` commands;
- subscription tables;
- per-user rate limit;
- different templates for channel and private message;
- delivery metrics.

### Status page

It is read-only and without authentication. It does not expose secrets, but if
the URL becomes public anyone can read the signals. There are no charts, filters
or per-event detail.

### Persistence and migrations

The schema is created with `CREATE TABLE IF NOT EXISTS`. There is no database
version. Before a destructive change you need:

- `PRAGMA user_version`;
- numbered and idempotent migrations;
- migration tests from a copy of the database.

### PWA

Postponed. The conditions that would justify it are in
[`02-technical-choices.md`](02-technical-choices.md). It should not be built
before having users, retention or an explicit request.

## Next steps, in order

| Priority | Work | Acceptance criterion |
|---|---|---|
| 1 | Real verification on Sprite | a real Form 4 generates a signal and a Telegram message |
| 2 | Pinecone connector | query and upsert work with the real index |
| 3 | Price enrichment (done) | `change1m` from Yahoo, drop rule visible |
| 4 | EDGAR recovery | persistent cursor and 5-day backfill |
| 5 | Real evaluations | four horizons saved after 60 trading days |
| 6 | SQLite migrations | `user_version` and upgrade tests |
| 7 | Weight calibration | walk-forward and comparison with the deterministic ranking |
| 8 | Protected API | token or basic auth if the URL is public |
| 9 | CI | GitHub Actions with typecheck, test and smoke |
| 10 | Metrics | counts per outcome, latency, errors per connector |
| 11 | PWA | only if the listed conditions are met |

## Non-urgent ideas

- Comparison with benchmarks other than SPY.
- Formal weight calibration with walk-forward.
- Personal watchlists.
- Ticker chart in the message.
- Weekly channel summary.
- Analysis of `4/A` and corrections.
- Detection of coordinated purchases across issuers in the same sector.
- Backtest of the thresholds.
- Support for Schedule 13D/13G.

## Known technical debt

- `node:sqlite` is synchronous: with a single process that is fine, with many
  concurrent queries it would become a bottleneck.
- The logger writes to stdout without rotation. On Sprite the logs end up in
  `/.sprite/logs/services/`, so rotation is handled by the runtime.
- The server has no rate limit. If the URL is public, it must be added.
- The status page has inline CSS and JS, a deliberate choice to avoid a build
  step.
- The `.env` file name is loaded with `--env-file-if-exists`; in production it
  must be protected with `600` permissions.

## What not to do

- Do not add an ORM for a few queries.
- Do not add a frontend framework for one page.
- Do not move to Postgres without a measured reason.
- Do not use the LLM to decide whether a signal exists.
- Do not promise returns.
- Do not publish the repository without approval.
