# Outsiders Agent

Autonomous agent that turns **SEC Form 4** insider buying into explained
Telegram signals.

https://github.com/user-attachments/assets/ac3c8c8f-55da-4637-8d70-7bf95690cc9e

[Watch the 90-second Hacksgiving demo in your browser](https://cdn.jsdelivr.net/gh/insider-cluster/outsiders-agent@main/docs/hacksgiving-demo.mp4)

It runs on a [Fly.io Sprite](https://fly.io/sprites) and was built for
[Fly.io Hacksgiving 2026](https://fly.io/hacksgiving).

**[Live demo](https://outsiders-agent-ipre.sprites.app/)** ·
[Hacksgiving](https://fly.io/hacksgiving) · [Fly.io](https://fly.io/) ·
[Fly.io Sprites](https://fly.io/sprites) · [Documentation](docs/)

The Java service uses PostgreSQL and starts without sample data.

![Public status page](docs/images/status-page.png)

## What it does

1. Reads Form 4 filings from SEC EDGAR, with the mandatory User-Agent and rate
   limit.
2. Stores open-market purchases of common stock, ignoring options and other
   transaction codes.
3. Applies cluster and single large-purchase rules to produce **candidates**.
4. **Triages** candidates, then searches and filters news with Exa.
5. Decides **alert**, **watchlist** or **silence**, with a confidence guard and a
   deterministic fallback.
6. Publishes only alerts on Telegram, with deduplication and 4096-character
   splitting.

Rules decide **whether** an event exists. The agent decides what to investigate,
which news to use, what to publish and how to rank future candidates. Structured
model outputs for triage, news filtering and the final decision are JSON
validated with Zod; free-text explanations have a token limit and always keep the
deterministic numbers alongside them. If the model is missing or wrong, the
deterministic fallback takes over.

The public page is read-only. The operational console `/admin` (HTTP Basic)
explains why a run produced no trigger, shows composed messages and can replay a
range of SEC dates.

## Scope of this demo

> The daily evaluation job records returns versus SPY as each trading horizon
> becomes available.

The demo focuses on the full decision pipeline: detection, triage, news,
decision and Telegram delivery. See the [roadmap](docs/07-roadmap.md) for what
comes next.

## Operations console

`/admin` redirects to `/admin/info`, where you can see diagnostics, recent
purchases and returns, candidates, and outgoing messages. Run an evaluation and
review saved results at `/admin/evaluations`, or download and analyze historical
filings at `/admin/operations`. The console is protected by HTTP Basic and is disabled
when `ADMIN_PASSWORD` is empty.

The screenshots below are captured from the live Sprite.

**Recent purchases** — the latest normalized P-code Form 4s, before the cluster rules.

![Recent purchases](docs/images/admin-recent-purchases.png)

**Historical operations** — download Form 4 and 4/A purchases for an inclusive
SEC filing-date range, then run the current rules on stored purchases for any
selected range. Analysis can be rerun without contacting EDGAR. Existing
candidates and signals remain deduplicated. Telegram delivery is opt-in for
new alerts and the selected ruleset stays pinned across restarts. To compare
rulesets against the same stored filings without publishing signals, use the
admin ruleset comparison.

The Java catalog includes **Minimum cluster size** and **Officer or broader
buying**, plus four single-purchase screens. All four require an acquisition
with transaction code `P`, no reported 10b5-1 plan, and a filing date on or
after the trade date. Filing limits are inclusive calendar days.

| Screen | Minimum purchase | File within | Additional requirement |
|---|---:|---:|---|
| Discretionary CEO/CFO purchases | $100,000 | 4 days | Reported CEO/CFO, directly held common or ordinary shares |
| Large CEO/CFO stake increase | $250,000 | 5 days | Reported CEO/CFO, at least 5% increase over positive prior holdings |
| Fast-filed discretionary purchase | $500,000 | 2 days | Any insider |
| Skin in the game | $250,000 | 5 days | At least 25% reported stake increase |

Historical rows without ownership details cannot qualify for the direct-share
screen. Comparing rulesets does not change the active one.

New download jobs save their filing list and results by accession. A job can
resume after a restart without fetching successful documents again. If a job
finishes with missing documents, **Retry failed downloads** uses the saved
filing list and fetches only those documents. Older jobs only recorded progress
by day and cannot retry individual filings. Historical downloads process up to
two dates at a time with `EDGAR_DOWNLOAD_CONCURRENCY` workers (default 6).
All requests and automatic retries share `EDGAR_MAX_RPS` and observe SEC
`Retry-After` responses.

**Candidates** — triage status, score and reasons, from the model or the fallback.

![Candidates](docs/images/admin-candidates.png)

**Signals** — composed outgoing messages with per-chunk delivery status.

![Signals](docs/images/admin-signals.png)

**Thresholds** — the detection and triage cutoffs behind each run.

![Thresholds](docs/images/admin-thresholds.png)

## Try it in two minutes

Requirements: Java 25, Maven, and PostgreSQL. In `.env` or the environment,
set `DATABASE_URL` to a development database whose role can create schemas, and set `SEC_USER_AGENT`
to a name and email address. Use `sslmode=disable` only
for a local server without TLS.

```bash
mvn -f java/pom.xml package
java -jar java/target/outsiders-agent-0.1.0-SNAPSHOT.jar
```

Then check:

```bash
curl http://localhost:3000/healthz
curl http://localhost:3000/api/signals
curl "http://localhost:3000/api/decisions?stage=final"
```

For the operations console, set `ADMIN_USER` and `ADMIN_PASSWORD` in the
service environment and open `/admin`. If `ADMIN_PASSWORD` is empty, `/admin` and
`/api/admin/*` respond `503`.

To compare against the TypeScript reference, install the Node 24 dependencies
and set `TEST_DATABASE_URL` to a disposable PostgreSQL database. Its role must
be allowed to create schemas:

```bash
npm ci
node java/verify-parity.ts
node java/verify-runtime.ts
```

## How it works

```text
SEC EDGAR → Form 4 parser → cluster / single-trade rules → candidates
          → triage → news (Exa) → decision → Telegram (alerts only)
```

The Spring Boot 4.2.0 HTTP server and agent jobs run in a single JVM.
The Java service uses PostgreSQL, with `outsiders_agent` as the default schema.
Integration tests use temporary schemas. The deployed Sprite uses Supabase;
run one writer per live schema.

Java runtime, verification, and rollback: [`java/README.md`](java/README.md).
TypeScript reference architecture: [`docs/01-architecture.md`](docs/01-architecture.md).

## Deploy

The app runs on the Sprite. Two scheduled Fly Machines act as HTTP clients:
`poll-cron` calls `/api/poll` hourly and `eval-cron` calls `/api/eval` three hours
after the NYSE close on trading days.

- Full Sprite procedure: [`docs/05-sprite-deploy.md`](docs/05-sprite-deploy.md).
- Fly scheduled machine, secrets and verification:
  [`docs/13-scheduler-polling.md`](docs/13-scheduler-polling.md).

The essential Sprite settings:

| Variable | Value | Why |
|---|---|---|
| `SCHEDULER_ENABLED` | `false` | the poll comes from the Fly machine |
| `POLL_SECRET` | long secret | auth for `/api/poll` and `/api/eval` |
| `SEC_USER_AGENT` | name and email | mandatory for SEC EDGAR |
| `DATABASE_URL` | Supabase Postgres URL | durable shared database |

Copy `.env.example` to `.env` if using an environment file, then `chmod 600 .env`. Startup
validation fails fast with the name of the missing variable and the remedy.

## Telegram

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
TELEGRAM_ALLOWED_CHAT_IDS=<chat id>
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<secret>
```

`TELEGRAM_CHAT_ID` receives alerts. `TELEGRAM_ALLOWED_CHAT_IDS` is the command
allowlist; when empty, only `TELEGRAM_CHAT_ID` is allowed. If
`TELEGRAM_WEBHOOK_URL` is set, the app registers the webhook at startup and does
not use long polling; otherwise it falls back to polling. The webhook also keeps
the Sprite awake when a command arrives.

Available commands:

| Command | What it does |
|---|---|
| `/help`, `/start` | list of commands |
| `/status` | agent, scheduler, database and connector status |
| `/signals [n]` | latest published signals (default 5, max 10) |
| `/watchlist [n]` | signals on the watchlist |
| `/decisions [n]` | latest final decisions with reasons |
| `/candidates [n]` | latest candidates and their status |
| `/weights` | current reason weights and samples |
| `/config` | current detection and decision thresholds |
| `/check_now` | start an asynchronous poll now |
| `/ping` | uptime and mock/live mode |

The native `/` menu is registered with `setMyCommands` at startup. Commands are
read-only and unauthorized chats are ignored. Details:
[`docs/12-telegram-commands.md`](docs/12-telegram-commands.md).

## API

| Method | Path | Description |
|---|---|---|
| GET | `/` | read-only status page |
| GET | `/healthz` | status, counters, connectors, scheduler |
| GET | `/actuator/health` | lightweight Spring Boot health probe including database connectivity |
| GET | `/api/signals` | published signals; filters `limit`, `ticker` |
| GET | `/api/signals/:id` | signal and evaluations |
| GET | `/api/evaluations` | recent 20-, 40- and 60-trading-day return evaluations |
| GET | `/api/decisions` | decision audit; filters `limit`, `action`, `stage` |
| GET | `/api/weights` | reason weights, samples and update |
| POST | `/api/feedback/apply` | apply returns feedback, secret `POLL_SECRET`, optional `{"horizon":20}` |
| POST | `/api/poll` | start an async poll, secret `POLL_SECRET` |
| POST | `/api/eval` | start an async eval, secret `POLL_SECRET` |
| POST | `/telegram/webhook` | Telegram webhook with secret header |
| GET | `/api/events` | SSE stream of new alerts |
| GET | `/admin` | redirects to `/admin/info`, HTTP Basic |
| GET | `/admin/info` | pipeline diagnostics, purchases, candidates, messages and recent returns, HTTP Basic |
| GET | `/admin/evaluations` | run evaluations, review returns, current rules and advisory rule proposals, HTTP Basic |
| GET | `/admin/operations` | download SEC filings and analyze stored purchases, HTTP Basic |
| GET | `/api/admin/overview` | silence diagnostics and pipeline counters |
| GET | `/api/admin/messages` | composed Telegram messages and errors |
| GET | `/api/admin/purchases` | recent purchases; query `q`, `limit` |
| GET | `/api/admin/candidates` | candidates; filter `status` |
| POST | `/api/admin/capture` | start historical `mode: "download"` or `mode: "analysis"` for `from` and `to` (YYYY-MM-DD); omitting `mode` retains the legacy combined replay |
| GET | `/api/admin/capture` | historical operation status and progress |
| POST | `/api/admin/capture/retry` | retry only the failed filings from the latest completed queued download |

Responses never contain tokens, gateway URLs or environment variables.

## Configuration

The full list with defaults and notes is in [`.env.example`](.env.example).
The values that matter most:

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | required | PostgreSQL connection URL |
| `SEC_USER_AGENT` | empty | required for the writer |
| `EDGAR_MAX_RPS` | `8` | maximum 10, SEC limit |
| `SCHEDULER_ENABLED` | `true` | internal interval; `false` on a Sprite |
| `POLL_SECRET` | empty | secret for poll, evaluation and manual feedback |
| `AGENT_ENABLED` | `true` | `false` restores the legacy rule-only path |
| `ADMIN_USER` | `admin` | HTTP Basic user for `/admin` |
| `ADMIN_PASSWORD` | empty | empty disables `/admin` |

The [Java runtime guide](java/README.md) describes which settings are needed
for a writer or read-only deployment.

## TypeScript reference commands

| Command | What it does |
|---|---|
| `npm run dev` | server in watch mode, mock by default |
| `npm run build` | compile TypeScript into `dist/` |
| `npm start` | run the compiled build |
| `npm test` | unit and integration tests with `node:test` and `TEST_DATABASE_URL` |
| `npm run typecheck` | strict TypeScript, no emit |
| `npm run smoke` | typecheck, tests, build, demo, boot and curl |
| `npm run demo` | two fake signals and the Telegram payload |
| `npm run demo:agent` | five candidates, triage, news, decisions, weights |

## Status and limits

The test suite exercises the whole pipeline with local provider stubs. Live
operation needs provider credentials and has not been exercised over a long
period. The weights are heuristic and can overfit with few samples.

Known gaps: the Pinecone connector path is only partially verified, and
long-running EDGAR capture still needs operational tuning. Details:
[`docs/07-roadmap.md`](docs/07-roadmap.md).

No financial advice: the signals describe public SEC data.

## Documentation

- [Architecture](docs/01-architecture.md)
- [Technical choices](docs/02-technical-choices.md)
- [SEC signals](docs/03-sec-signals.md)
- [Sprite connectors](docs/04-sprite-connectors.md)
- [Deploying on a Sprite](docs/05-sprite-deploy.md)
- [Why the agentic layer is a differentiator](docs/06-agentic-layer.md)
- [Roadmap](docs/07-roadmap.md)
- [Security and privacy](docs/08-security-and-privacy.md)
- [Decision agent](docs/10-decision-agent.md)
- [Supabase database](docs/11-supabase.md)
- [Telegram commands](docs/12-telegram-commands.md)
- [Polling, Task and webhook](docs/13-scheduler-polling.md)

## License

MIT, Copyright (c) 2026 Alberto Minetti. See [`LICENSE`](LICENSE).
