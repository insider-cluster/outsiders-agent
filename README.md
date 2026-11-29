# Outsiders Agent

Autonomous agent that reads **SEC Form 4** filings, turns insider purchases
into candidates, submits them to triage, searches for news, decides whether to
alert or add to the watchlist, and publishes only the alerts on Telegram. It was
built for **Hacksgiving 2026** and runs on a Fly.io **Sprite**.

The repository works right away in **mock mode**: no credentials, no network
calls, two sample signals already present. Real mode is wired in but inert until
keys and connectors are configured.

## What it is

Outsiders is an intelligence product on public SEC data. The agent:

1. reads Form 4 filed with the SEC, with a mandatory User-Agent and rate limit;
2. normalizes only purchases and sales of common stock, ignoring options and
   other codes;
3. applies the cluster and single large purchase rules already used by the
   project's correlator;
4. saves every event as a **candidate** and runs a triage: the model, or a
   deterministic ranking, chooses which ones to dig into;
5. generates search queries, uses Exa and filters the relevant news;
6. decides **alert**, **watchlist** or **silence** with a confidence guard and a
   deterministic fallback;
7. delivers only alerts on Telegram, with deduplication and split at 4096
   characters;
8. measures performance at 1, 5, 20 and 60 days against SPY and uses the 20-day
   result to update, transparently and idempotently, the reason weights.

Deterministic rules still decide **whether** an event exists. The agentic layer
decides what to dig into, which news to use, what to alert and how to update the
weights. Every model output is JSON validated with Zod; if the model is missing
or gets it wrong, the deterministic fallback steps in. Details are in
[`docs/10-decision-agent.md`](docs/10-decision-agent.md).

The public status page is deliberately minimal and read-only. The operational
console `/admin`, protected by HTTP Basic, explains why a run produced no
trigger, shows the composed messages and lets you re-run the capture over a range
of SEC dates. The decision to deliver on Telegram instead of building a PWA is
documented in [`docs/02-technical-choices.md`](docs/02-technical-choices.md).

## Two-minute demo

Requirements: Node 24 or higher. No keys, no external database.

```bash
npm install
npm run demo       # two fake signals and Telegram payload
npm run demo:agent # five candidates, triage, news, decisions and weights
npm run dev        # status page + API on http://localhost:3000
```

In another terminal:

```bash
curl http://localhost:3000/healthz
curl http://localhost:3000/api/signals
curl "http://localhost:3000/api/decisions?stage=final"
curl http://localhost:3000/api/weights
```

The status page shows the signals, the agent's decisions, the connector status
and updates in real time via SSE on `/api/events`.

For the operational console set `ADMIN_USER` and `ADMIN_PASSWORD` in `.env`, then
open `http://localhost:3000/admin`: the browser asks for credentials. If
`ADMIN_PASSWORD` is empty, `/admin` and `/api/admin/*` respond `503`.

Full verification, with typecheck, tests, build, start on a free port and curl:

```bash
bash scripts/smoke.sh
```

## Setup

Three paths: local demo, deployment on the Sprite, hourly trigger on Fly.

### 1. Local, mock mode

Requirements: Node 24 or higher. No keys, no external database.

```bash
node --version          # >= 24
npm ci
npm run typecheck
npm test
npm run dev             # http://localhost:3000
```

No `.env` needed: `MOCK_MODE` is `true` and no connector is called. To try the
`/admin` console just add `ADMIN_USER` and `ADMIN_PASSWORD` to `.env`.

### 2. Real on the Sprite

The full procedure is in [`docs/05-sprite-deploy.md`](docs/05-sprite-deploy.md).
The minimum:

```bash
cp .env.example .env
chmod 600 .env
# MOCK_MODE=false, SEC_USER_AGENT, DATABASE_URL, connector keys

npm run typecheck && npm test && npm run build
tar -czf /tmp/outsiders-agent.tgz \
  --exclude=.env --exclude=.git --exclude=node_modules \
  --exclude=dist --exclude=data .
sprite file push /tmp/outsiders-agent.tgz /home/sprite/outsiders-agent.tgz
sprite exec --no-stdin -- bash -c \
  'tar -xzf /home/sprite/outsiders-agent.tgz -C /home/sprite/outsiders-agent &&
   cd /home/sprite/outsiders-agent && npm ci && npm run build'
sprite exec --no-stdin -- sprite-env services restart outsiders-agent
```

The Sprite pauses between one trigger and the next. The process stays up only
during work, thanks to the Task API (`src/sprite/task-hold.ts`). That is why the
internal scheduler must be turned off and the poll comes from outside:

| Variable | Value | Why |
|---|---|---|
| `SCHEDULER_ENABLED` | `false` | no internal `setInterval` |
| `EVAL_ON_POLL` | `false` | the eval has its own endpoint |
| `POLL_SECRET` | long secret | auth for `/internal/poll` and `/internal/eval` |
| `EDGAR_MAX_DOCUMENTS_PER_POLL` | `200` | documents per run |
| `EDGAR_MAX_PAGES` | `10` | Atom pages, up to 1000 entries |
| `EVAL_BATCH_SIZE` | `50` | signals per eval |

`SCHEDULER_ENABLED=true` only makes sense if the app runs on an always-on
machine, not on a Sprite that sleeps.

### 3. Telegram

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id>
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<secret>
```

If `TELEGRAM_WEBHOOK_URL` is present, on startup the app registers the webhook
and does not start long polling. The webhook keeps the Sprite awake when a
command arrives. Available commands: `/status`, `/signals`, `/watchlist`,
`/decisions`, `/candidates`, `/weights`, `/config`, `/check_now`, `/ping`,
`/help`.

### 4. Hourly trigger on Fly

The app runs on the Sprite, so the repository does not contain a `fly.toml` and
is not deployed with `fly deploy`: on Fly only the `poll-cron` Machine exists, an
HTTP client that calls the Sprite. Scheduling is a field of the Machine and is
set via CLI or API.

Prerequisites: `fly auth login` and the container app `outsiders-agent`
(`fly apps create outsiders-agent`, once). The two values live in the app
secrets, not in the machine config: `POLL_SECRET` is the only sensitive one,
`SPRITE_URL` is public but travels with it. From the repository root:

```bash
sprite exec --no-stdin -- bash -lc \
  'cd /home/sprite/outsiders-agent &&
   grep -E "^(POLL_SECRET|PUBLIC_BASE_URL)=" .env |
   sed "s|^PUBLIC_BASE_URL=|SPRITE_URL=|"' |
  fly secrets import -a outsiders-agent

fly machine run curlimages/curl:8.10.1 \
  -a outsiders-agent -r fra -n poll-cron \
  --schedule hourly \
  --vm-memory 256 --vm-cpus 1 --vm-cpu-kind shared \
  --entrypoint /bin/sh \
  -- -c "$(cat scripts/poll-once.sh)"
```

`scripts/poll-once.sh` is the single source of the command (POST to
`/internal/poll`, exit `0` only on `2xx`). The machine does not stay on: it runs
at the scheduled time and stops right after, with an empty `config.env`: the two
values come from secrets at every start.

Full procedure, secret rotation, schedule change and verification:
[`docs/13-scheduler-polling.md`](docs/13-scheduler-polling.md).

- One call per hour; the machine lives a few seconds and stops.
- The body is optional: without `reason` the endpoint uses `external`.
- `hourly` is the only useful granularity: the API rejects cron expressions like
  `*/10 * * * *`.
- `POLL_SECRET` and `SPRITE_URL` are app secrets: `fly secrets list` shows only
  digests and `fly secrets deploy` does not apply (no Fly Launch machine). They
  take effect from the machine's next start.
- The eval is not scheduled: `POST /internal/eval` is ready for a second
  `--schedule daily` machine.

If in the future the app ran on an always-on machine, set
`SCHEDULER_ENABLED="false"` in `.env` so it does not poll in parallel with the
external scheduler.

### 5. Admin and CI

```env
ADMIN_USER=admin
ADMIN_PASSWORD=<at least 8 characters>
```

With an empty `ADMIN_PASSWORD` `/admin` and `/api/admin/*` respond `503`.
The console exposes diagnostics, Telegram messages and historical replay.

CI is in [`.github/workflows/ci.yml`](.github/workflows/ci.yml): on every push
to `main` and on every pull request it runs `npm ci`, typecheck, tests and build,
plus a smoke test that starts the server in mock on a free port.

### 6. Verification

```bash
curl -sS https://<sprite-url>/healthz | jq '{status, jobs, prices, connectors}'
```

Quick checks:

- `jobs.running` is `null` outside a run;
- `jobs.last_reason` becomes `external` after a run of the Fly machine;
- `prices.enabled` is `true` and `failures` stays low;
- `connectors.*` are `ready`;
- after a run, `sprite exec --no-stdin -- curl -sS --unix-socket /.sprite/api.sock http://sprite/v1/tasks` returns `{"tasks":[]}`.

The app logs are in the file, not in a dedicated command:

```bash
sprite exec --no-stdin -- tail -n 100 /.sprite/logs/services/outsiders-agent.log
sprite exec --no-stdin -- tail -f /.sprite/logs/services/outsiders-agent.log
```

## Architecture

```text
SEC EDGAR
   │
   ▼
edgar/client.ts ──▶ edgar/form4.ts
                           │
                           ▼
                    rules/cluster.ts ─────────▶ candidates (pending)
                                                        │
                                                        ▼
                                                  agent/triage.ts
                                                   │    │     │
                                     agent/news.ts  │    │  agent/decision.ts
                                      (Exa + LLM)   │    │     (LLM/fallback)
                                                   ▼    ▼     ▼
                                              news_items  signals
                                                           │
                              ┌────────────────────────────┼───────────────┐
                              ▼                            ▼               ▼
                        Telegram (alert)            watchlist         silence
                              │                            │
                              └────────────┬───────────────┘
                                           ▼
                                    eval/returns.ts
                                           │
                                           ▼
                                   agent/weights.ts
                                           │
                                           ▼
                                    Hono / SSE / status page
```

Everything lives in a single Node process: HTTP server, scheduler and agent loop.
SQLite on the Sprite's persistent filesystem keeps candidates, signals, news,
decisions, seen transactions, deliveries, evaluations and weights between one
wake-up and the next. In production the database can be Supabase Postgres: the
backend is chosen by `DATABASE_URL` when `MOCK_MODE=false`.

## Signal flow

1. The EDGAR poller downloads the new Form 4s.
2. The parser produces normalized purchase (`P`) and sale (`S`) records.
3. The rules compute clusters and large purchases, with a deterministic `event_id`.
4. The candidate is saved in `candidates` with `base_score`, `weighted_score`,
   `reason_codes` and status `pending`. The correlation state is not touched yet.
5. Triage chooses up to `AGENT_TRIAGE_TOP_K` candidates. The others move to
   `rejected` and are not proposed again with the same `event_id`.
6. For each selected one the agent generates up to three queries, searches news
   with Exa, filters them and saves the relevant ones in `news_items`.
7. The final decision produces `alert`, `watchlist` or `silence`. An alert is
   inserted in `signals`, delivered on Telegram and evaluated; a watchlist is
   saved and evaluated as a counterfactual but not delivered; a silence records
   only the decision.
8. Every terminal outcome updates `correlation_state`, so the deterministic
   deduplication stays valid.
9. The 20-day evaluations feed `weights` and `weight_history`. The weights
   change the future ranking of candidates, not the detection.

## Rules

The default values match the existing correlator.

| Rule | Default | Meaning |
|---|---|---|
| `CLUSTER_MIN_INSIDERS` | 2 | distinct insiders in the window |
| `CLUSTER_DAYS` | 5 | window days, endpoints included |
| `MIN_BUY_CLUSTER` | 10.000 USD | at least one purchase above threshold per insider |
| `MIN_TOTAL` | 500.000 USD | cluster total |
| `BIG_TRADE` | 1.000.000 USD | single purchase threshold |
| `STAKE_JUMP_PCT` | 25% | growth of the personal stake |
| `EXPIRE_DAYS` | 10 | deduplication state expiry |
| `SINGLE_BIG_ENABLED` | true | enables the single purchase rule |

The single large purchase requires the economic threshold and at least one of:
first purchase in 12 months, personal stake increased by at least 25%, purchase
by the company's top management (CEO, CFO, chairman, chair). The full detail,
including the score calculation, is in
[`docs/03-sec-signals.md`](docs/03-sec-signals.md).

## API

| Method | Path | Description |
|---|---|---|
| GET | `/` | read-only status page |
| GET | `/healthz` | status, counters, connectors, scheduler |
| GET | `/api/signals?limit=50&ticker=ACMR` | published signals (alerts and watchlist) |
| GET | `/api/signals/:id` | signal and evaluations |
| GET | `/api/decisions?limit=50&action=alert&stage=final` | decision audit |
| GET | `/api/weights` | reason weights, samples and update |
| POST | `/api/feedback/apply` | applies the returns feedback, optional body `{"horizon":20}` |
| POST | `/internal/poll` | starts an asynchronous poll, `202`, secret `POLL_SECRET` |
| POST | `/internal/eval` | starts an asynchronous eval, `202`, secret `POLL_SECRET` |
| POST | `/telegram/webhook` | Telegram webhook with secret header |
| GET | `/api/events` | SSE stream of new alerts |
| GET | `/admin` | operational console, HTTP Basic (`ADMIN_USER` / `ADMIN_PASSWORD`) |
| GET | `/api/admin/overview` | silence diagnostics, counters, last poll, connectors and thresholds |
| GET | `/api/admin/messages?limit=50` | composed Telegram messages, per-chunk status and errors |
| GET | `/api/admin/purchases?q=acme&limit=100` | recent purchases with full-text search |
| GET | `/api/admin/candidates?status=pending` | candidates with scores and reasons |
| POST | `/api/admin/capture` | starts the replay, body `{"from":"2026-10-01","to":"2026-10-31","max_documents_per_day":200,"force":false,"deliver":false}` |
| GET | `/api/admin/capture` | replay status and progress |
| POST | `/api/admin/capture/cancel` | requests the replay cancellation |

Responses do not contain tokens, gateway URLs or environment variables.

## Operational console

`/admin` answers three questions:

1. **Why did nothing fire?** The diagnostics section cross-references mode,
   scheduler, last error, purchases read, rules, candidates pending or
   discarded, connectors and deliveries. Every item has a concrete remedy. The
   **Last polls** panel separates `external` (cron/Fly), `telegram`
   (`/check_now`) and the internal scheduler. **Recent purchases** is paginated
   at 10 rows and has a full-text search on ticker, insider, role, issuer and
   accession.
2. **Which messages went out?** Every signal shows the composed Telegram text,
   the per-chunk status, the `message_id` and any error.
3. **Can I recapture a period?** The replay uses the EDGAR daily index: you
   choose start date, end date and document limit per day. The default stays 200
   documents/day, but the cap is 5,000: a recent day has about 1,300-1,400
   Form 4s. By default it sends nothing on Telegram and skips filings already
   seen; `force` ignores the interval dedup, `deliver` enables sending. The
   status is saved after every day: if the service restarts, the capture returns
   to `interrupted` and resumes from the next day with the **Resume** button. For
   the whole duration a Task API lease is held (`outsiders-agent-capture`), so
   the Sprite does not pause even if you close the tab.

The credentials live in the Sprite's `.env`, with `600` permissions and never
committed:

```bash
chmod 600 .env
# ADMIN_USER=admin
# ADMIN_PASSWORD=<at least 8 characters>
```

The replay holds the scheduler lock for the whole duration, updates the progress
bar day by day and can be cancelled between one day and the next. Use `force`
with care: signals stay idempotent by `event_id`, but the replay can create
candidates on historical data also using later purchases already present in the
database.

## Configuration

Copy `.env.example` to `.env` only for real mode. In mock mode the file is not
needed.

| Variable | Default | Notes |
|---|---|---|
| `MOCK_MODE` | `true` | no network, local fixtures |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./data/outsiders.db` | SQLite; `:memory:` in tests |
| `DATABASE_URL` | empty | Postgres/Supabase; used with `MOCK_MODE=false` |
| `SEC_USER_AGENT` | empty | mandatory outside mock, real name and email |
| `EDGAR_MAX_RPS` | `8` | maximum 10, SEC limit |
| `POLL_INTERVAL_SECONDS` | `120` | real scheduler |
| `SPRITES_GATEWAY_URL` | Sprites gateway | base of the connectors |
| `PINECONE_CONNECTION_ID` | empty | similar signal memory via gateway |
| `PINECONE_API_KEY` | empty | direct alternative: Pinecone API key |
| `PINECONE_HOST` | empty | direct Pinecone index host |
| `EXA_CONNECTION_ID` | empty | news via gateway |
| `EXA_API_KEY` | empty | news with direct key |
| `OLLAMA_CONNECTION_ID` | empty | explanation model |
| `TELEGRAM_BOT_TOKEN` | empty | alternative to the gateway |
| `TELEGRAM_GATEWAY_URL` | empty | `sendMessage` endpoint via gateway |
| `TELEGRAM_CHAT_ID` | empty | destination channel or chat |
| `TELEGRAM_ALLOWED_CHAT_IDS` | empty | command allowlist; empty = only `TELEGRAM_CHAT_ID` |
| `TELEGRAM_WEBHOOK_SECRET` | empty | secret header of the Telegram webhook |
| `TELEGRAM_WEBHOOK_URL` | empty | full URL registered at startup; activates the webhook |
| `SCHEDULER_ENABLED` | `true` | internal setInterval; `false` on Sprite with external cron |
| `EVAL_ON_POLL` | `true` | `false` for eval only via `/internal/eval` |
| `POLL_SECRET` | empty | secret for `/internal/poll` and `/internal/eval` |
| `PUBLIC_BASE_URL` | empty | public base URL of the deployment |
| `EDGAR_MAX_DOCUMENTS_PER_POLL` | `100` | documents per poll |
| `EDGAR_MAX_PAGES` | `10` | Atom pages per poll |
| `EVAL_BATCH_SIZE` | `50` | eval per job |
| `PRICE_API_URL` | Yahoo chart | public price API base |
| `PRICE_ENRICH_ENABLED` | `true` | change1m for `DROP_PCT`; off = no call |
| `PRICE_TIMEOUT_MS` | `8000` | timeout per single price request |
| `PRICE_CACHE_TTL_SECONDS` | `900` | price cache per ticker |
| `PRICE_LOOKBACK_DAYS` | `45` | days of history for the one-month drop |
| `AGENT_ENABLED` | `true` | triage and decision; `false` restores the legacy path |
| `AGENT_TRIAGE_TOP_K` | `5` | candidates dug into per run |
| `AGENT_TRIAGE_MAX_CANDIDATES` | `20` | candidates passed to the model |
| `AGENT_MIN_SCORE` | `45` | triage fallback threshold |
| `AGENT_ALERT_MIN_CONFIDENCE` | `65` | below threshold an alert becomes watchlist |
| `AGENT_WATCHLIST_MIN_CONFIDENCE` | `40` | below threshold everything becomes silence |
| `AGENT_FEEDBACK_ENABLED` | `true` | learning from returns |
| `AGENT_FEEDBACK_HORIZON` | `20` | feedback horizon |
| `AGENT_FEEDBACK_MIN_SAMPLES` | 1 mock / 5 real | minimum samples to change the ranking |
| `AGENT_LEARNING_RATE` | `0.05` | size of the update |
| `AGENT_WEIGHT_MIN` | `0.5` | lower clamp |
| `AGENT_WEIGHT_MAX` | `2.0` | upper clamp |
| `ADMIN_USER` | `admin` | HTTP Basic user for `/admin` |
| `ADMIN_PASSWORD` | empty | admin password; empty disables `/admin` |
| `ADMIN_CAPTURE_MAX_DAYS` | `92` | maximum days for a replay |
| `ADMIN_CAPTURE_MAX_DOCUMENTS_PER_DAY` | `200` | maximum Form 4s extracted per day |

Validation is done with Zod at startup. If a mandatory value is missing the
process exits immediately with a message indicating the variable and the remedy.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | starts the server in watch mode, mock by default |
| `npm run build` | compiles TypeScript into `dist/` |
| `npm start` | runs the compiled build |
| `npm test` | tests with `node:test`, no network |
| `npm run typecheck` | strict TypeScript, no emit |
| `npm run smoke` | typecheck, tests, build, demo:agent, boot and curl |
| `npm run demo` | two fake signals and Telegram payload |
| `npm run demo:agent` | five candidates, triage, news, decisions and weights |

## Structure

```text
src/
  main.ts             startup: config, db, connectors, server, scheduler
  config.ts           env validated with Zod, mock by default
  server.ts           Hono, health, API, SSE, node:http adapter
  db.ts               node:sqlite: signals, purchases, deliveries, evals
  db-pg.ts            Supabase Postgres backend
  db-factory.ts       SQLite/Postgres choice
  db-interface.ts     shared AgentDb contract
  edgar/              EDGAR client and Form 4 parser
  rules/              cluster/single types and rules
  agent/              loop, triage, news, decision, weights, model, jobs
  market/             Yahoo price enrichment for change1m
  sprite/             Task API hold
  admin/              silence diagnostics and historical capture jobs
  connectors/         Pinecone, Exa, Telegram, Telegram commands
  eval/               returns at 1/5/20/60 days
  mock/               deterministic demo fixtures
  web/                status page and admin console without framework
public/               favicon and static assets
test/                 rules and parser, with XML fixtures
scripts/              smoke and demo
docs/                 English documentation
```

## Status and limits

The project is a working scaffold, not a complete product. In mock mode the whole
path really runs, from the rule to the simulated delivery, through triage, news,
decision and weights. In production the database can be Supabase Postgres, while
mock and tests use SQLite. Still to be verified are the exact paths of the
Pinecone connector, EDGAR polling over a long period and the evaluations when the
stock market days are sufficient. The weights are heuristic and may suffer from
overfitting with few samples. The itemized list is in
[`docs/07-roadmap.md`](docs/07-roadmap.md).

No financial advice: the signals describe public SEC data.

## Documentation

- [Architecture](docs/01-architecture.md)
- [Technical choices](docs/02-technical-choices.md)
- [SEC signals](docs/03-sec-signals.md)
- [Sprite connectors](docs/04-sprite-connectors.md)
- [Deploying on Sprite](docs/05-sprite-deploy.md)
- [Hacksgiving submission](docs/06-hackathon-submission.md)
- [Roadmap](docs/07-roadmap.md)
- [Security and privacy](docs/08-security-and-privacy.md)
- [Demo script](docs/09-demo-script.md)
- [Decision agent](docs/10-decision-agent.md)
- [Supabase database](docs/11-supabase.md)
- [Telegram commands](docs/12-telegram-commands.md)
- [Polling, Task and webhook](docs/13-scheduler-polling.md)

## License

MIT, Copyright (c) 2026 Alberto Minetti. See [`LICENSE`](LICENSE).
