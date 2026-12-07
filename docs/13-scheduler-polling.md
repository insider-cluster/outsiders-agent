# Asynchronous polling, Sprites Tasks and Telegram webhook

This page describes the trigger layer of the Sprite deployment.

## Model

```text
external cron / Telegram / admin
        │
│ POST /api/poll or /check_now
        ▼
AgentJobs
  ├── single-flight lock
  ├── Sprites Task (avoids the pause during work)
  └── runPoll() in background
        │
        └── immediate 202 response
```

The internal `setInterval` stays in the code, but is disabled on Sprite with:

```env
SCHEDULER_ENABLED=false
```

On a local always-on machine it can stay active.

## Endpoints

### `POST /api/poll`

The legacy `/internal/poll` route also calls this handler. Use `/api/poll` for
the Fly scheduled machine because Sprite gateway authentication can intercept
requests to `/internal/poll`.

Protected by:

```text
Authorization: Bearer <POLL_SECRET>
```

Response:

```json
{
  "accepted": true,
  "run_id": "uuid",
  "reason": "started",
  "task_available": true
}
```

The canonical route returns `202 Accepted` when work starts, `409 Conflict`
when another job owns the slot, and `503 Service Unavailable` when admission
is unavailable. The legacy alias retains its response status for compatibility.

Accepted reasons:

```text
external
internal
```

The optional body can be:

```json
{ "reason": "internal" }
```

### `POST /api/eval`

Uses `Authorization: Bearer <POLL_SECRET>` and starts in the background:

```text
loop.evaluateRecent(EVAL_BATCH_SIZE)
```

The batch evaluates existing alerts and watchlist signals using the triggering
Form 4's SEC filing date. Entry uses the close on the filing session (or the
next session for a non-trading day). The 20-, 40- and 60-day exits use
completed SPY trading sessions and the same exit dates for the ticker and SPY.
Missed runs can catch up on unsaved horizons.

Returns `202 Accepted` when the job starts, `409 Conflict` when another poll or
evaluation holds the job slot, and `503 Service Unavailable` when the job or
Sprite Task is unavailable. `/internal/eval` remains compatible with existing
clients; use `/api/eval` through the Sprite gateway.

Live polls never calculate returns. `EVAL_ON_POLL` only controls synthetic
evaluations in mock mode. Feedback from saved evaluations remains part of the
poll pipeline.

### Dashboard and admin API

| Route | Authentication | What it does |
|---|---|---|
| `POST /api/poll` | `Bearer <POLL_SECRET>` | Starts SEC EDGAR feed and Form 4 ingestion, which can create new signals. |
| `POST /api/eval` | `Bearer <POLL_SECRET>` | Starts a batch of return evaluations for existing signals using Yahoo Finance prices for the ticker and SPY. |
| `GET /api/evaluations?limit=8` | Public | Reads saved horizon rows, newest first. It makes no price requests. |
| `GET /api/admin/evaluations` | HTTP Basic | Reads the job slot and the latest evaluation run since service start. |
| `POST /api/admin/evaluations` | HTTP Basic and `X-Outsiders-Action: evaluate` | Starts the same evaluation job as the Fly Machine, with `admin` recorded as the trigger. |

The `/admin/evaluations` page can start an evaluation and refreshes the run
status while it is active. Saved results remain available after a restart;
the latest run status is in memory.

`/admin/evaluations` lists all saved results for the active horizons, 25 per page,
with a filter for signals or watchlist entries. It shows the current rules and
reason weights, and the arithmetic averages for return and excess return versus
SPY. Each average excludes missing values.
Old 1- and 5-day rows are retained in storage but excluded from active reports.
The proposal button sends the selected horizon, summary and up to 20 recent
observations to the configured agent. The proposal endpoint has no write access
to settings or rules.

### `POST /telegram/webhook`

Verifies:

```text
X-Telegram-Bot-Api-Secret-Token: <TELEGRAM_WEBHOOK_SECRET>
```

Then it passes the update to `TelegramCommands.handleUpdate()` and immediately responds `200`.

## Telegram commands

New commands:

| Command | Effect |
|---|---|
| `/check_now` | starts an asynchronous poll with reason `telegram` |

The webhook is not managed from Telegram: it is configured by env and registered
at startup.

## Sprites Tasks

The Sprites Task is not a process and not a scheduler. It is a lease:

```text
POST   /v1/tasks
PUT    /v1/tasks/outsiders-agent
DELETE /v1/tasks/outsiders-agent
```

It is created before responding `202`, so the Sprite does not go to sleep while the poll runs. It is released at the end.

The app uses four tasks, with distinct names:

| Task | Who takes it | Expiry |
|---|---|---|
| `outsiders-agent-job` | poll (`AgentJobs`) | 5m, renewed every 60s |
| `outsiders-agent-eval` | return evaluation (`AgentJobs`) | 5m, renewed every 60s |
| `outsiders-agent-capture` | backfill `/admin` | 1h, renewed every 60s |
| `outsiders-agent-command` | Telegram commands | 2m |

The default expiry is `5m`, renewed every 60 seconds if the job lasts.

Outside a Sprite `/.sprite/api.sock` does not exist: the Task is a no-op.

## Configuration

```env
SCHEDULER_ENABLED=false
EVAL_ON_POLL=false
POLL_SECRET=<secret>
TELEGRAM_WEBHOOK_URL=https://<sprite-url>/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=<secret>

EDGAR_MAX_DOCUMENTS_PER_POLL=200
EDGAR_MAX_PAGES=10
EVAL_BATCH_SIZE=50
AGENT_TRIAGE_MAX_CANDIDATES=50
```

## External cron example

```bash
curl -fsS -X POST "https://<sprite-url>/api/poll" \
  -H "Authorization: Bearer $POLL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"reason":"external"}'
```

The response is immediate; the poll continues in the Sprite thanks to the Task.

## Fly Scheduled Machine

The scheduled machine that triggers the poll lives in the Fly app
`outsiders-agent` and **does not** run the application: it is only an HTTP client.

```text
name:      poll-cron
image:     curlimages/curl:8.10.1
region:    fra
VM:        shared-cpu-1x, 256 MB
schedule:  hourly
env:       SPRITE_URL, POLL_SECRET
```

Command:

```bash
curl -fsS -m 30 -X POST "${SPRITE_URL%/}/api/poll" \
  -H "Authorization: Bearer $POLL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"reason":"external"}'
```

### One call per hour

The API accepts only `hourly`, `daily`, `weekly` and `monthly`; a cron like
`*/10 * * * *` is rejected:

```text
invalid schedule was set */10 * * * *
```

The machine makes **a single call per hour** and stops right after (about 2
seconds of lifetime out of 3600).

The Atom feed discovers up to the configured page cap on every poll. The
document budget is applied to the durable PostgreSQL queue, not the first
entries in the feed. Downloaded purchases stay in the queue until analysis
finishes, so analysis retries do not ask EDGAR for the document again. Once a
filing date has closed, the daily index reconciles missed accessions.
`/check_now` can request an additional poll.

The command is in [`scripts/poll-once.sh`](../scripts/poll-once.sh), the same
source used to create the Machine: it does `POST /api/poll` with
`reason: "external"`, prints the HTTP code and does not return the body.

On `202 Accepted` the process exits with `0`, the machine stops and restarts at
the next hour. On a network error or any other response it exits with `1` and the
`restart policy: on-failure` (max 3 attempts) makes it retry: polls are
idempotent and single-flight, so a retry does not duplicate work.

### Creation

The repository does not contain a `fly.toml`: the Fly app only serves to host the
client machine, not to deploy the application. The complete recipe is this,
run from the repository root.

1. Authentication and container app (only once):

```bash
fly auth login
fly apps create outsiders-agent   # skip if the app already exists: fly apps list
```

`outsiders-agent` has neither release nor volume: if a Machine with
the application image showed up, it would be a deploy by mistake, not this
procedure.

2. App secrets, read from the Sprite and never printed on screen:

```bash
sprite exec --no-stdin -- bash -lc \
  'cd /home/sprite/outsiders-agent &&
   grep -E "^(POLL_SECRET|PUBLIC_BASE_URL)=" .env |
   sed "s|^PUBLIC_BASE_URL=|SPRITE_URL=|"' |
  fly secrets import -a outsiders-agent
```

`POLL_SECRET` is the only sensitive material; `SPRITE_URL` is public
(`sprite info` → `Auth: public`) but it stays in the secrets like the other one, so the
machine config stays empty. `fly secrets list -a outsiders-agent` shows
only the digests: the values cannot be read back.

On this app `fly secrets deploy` responds `no machines available to deploy`,
because there is no Fly Launch machine. It is not needed: the secrets are injected
at the startup of the next machine, and the check in step 4 proves it.

3. Creation of the scheduled Machine, without `-e`:

```bash
fly machine run curlimages/curl:8.10.1 \
  -a outsiders-agent -r fra -n poll-cron \
  --schedule hourly \
  --vm-memory 256 --vm-cpus 1 --vm-cpu-kind shared \
  --entrypoint /bin/sh \
  -- -c "$(cat scripts/poll-once.sh)"
```

`scripts/poll-once.sh` is the single source of the command: if the script changes, the
machine must be recreated (or its `cmd` updated with `fly machine update`).
The current Machine runs this file, has an empty `config.env` and takes
`SPRITE_URL` and `POLL_SECRET` from the app secrets at every startup.

The machine does not stay on: it runs the script, exits and stops, and restarts
at the scheduled time. The resulting config is the one currently in production:
`restart policy: on-failure` with `max_retries: 3`, guest `shared` 1 CPU /
256 MB, `schedule: hourly`, no HTTP service, no variable in `env`.
An immediate run at creation is harmless: the poll is single-flight.
To force a run there is `/check_now` on Telegram or `POST /api/poll` by hand.

4. Verify that the schedule is registered and that the secrets arrive:

```bash
fly machine list -a outsiders-agent   # SCHEDULE column = hourly
fly machine status <machine-id> -a outsiders-agent   # [env] must be empty
fly logs -a outsiders-agent --machine <id> | grep "poll http"
```

With an empty `config.env`, a `poll http=202` log proves that `SPRITE_URL` and
`POLL_SECRET` were injected from the secrets: without them the script exits
immediately with `SPRITE_URL is not set`.

The detail of the logs and of the `jobs.last_reason` field is in [Poll verification](#poll-verification).

### Changes and rotation

```bash
# schedule change
fly machine update <machine-id> -a outsiders-agent --schedule daily

# removal
fly machine destroy <machine-id> -a outsiders-agent
```

`SPRITE_URL` and `POLL_SECRET` are app secrets, not machine `env`:
the machine config does not expose them and `fly secrets list` shows only digests.
They remain readable by anyone who can run a process inside a machine of the app.

When `POLL_SECRET` rotates it must be updated in two places, otherwise the machine
receives `401` and the external poll stops:

```bash
# 1. Sprite: new value in .env (chmod 600), then service restart
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && sprite-env services restart outsiders-agent'

# 2. Fly app: overwrites the secret, without touching the machine
fly secrets set POLL_SECRET="<new-value>" -a outsiders-agent
```

The new secret takes effect from the next startup of the machine: no
`fly secrets deploy` (it fails with `no machines available to deploy`) and no
`--env` on the machine.

### After-close evaluation Machine

Deploy the Sprite code first and keep `SCHEDULER_ENABLED=false` there. Live
polls never run return evaluations inline. Create a separate Machine in the
same Fly app, reusing the existing `SPRITE_URL` and `POLL_SECRET` app secrets:

```bash
fly machine run node:24-bookworm-slim \
  -a outsiders-agent -r fra -n eval-cron \
  --schedule hourly --restart on-failure \
  --vm-memory 256 --vm-cpus 1 --vm-cpu-kind shared \
  --entrypoint /usr/local/bin/node \
  -- --input-type=module-typescript -e "$(cat scripts/eval-schedule.ts)"
```

Fly's native schedules are approximate. `eval-cron` checks the clock hourly,
and exits without waking the Sprite outside the evaluation window. An early
check waits on Fly until three hours after the NYSE core close: **7 p.m.
Eastern** on regular days and **4 p.m. Eastern** on early-close days. Late
checks can catch up. The calendar skips weekends and NYSE holidays and currently
covers the published dates through 2028.

The trigger includes `X-Evaluation-Session` with the Eastern trading date.
The Sprite stores the last completed scheduled session and returns `200` for
a duplicate. If signal processing is active, Fly retries every 30 seconds.
Evaluation holds the same agent-loop lock as ingestion and historical capture,
and its dedicated Sprite Task keeps it awake until work finishes. Manual admin
runs use the same lock and are available outside the scheduled window.

```bash
fly machine list -a outsiders-agent   # both Machines use hourly wake-ups
fly logs -a outsiders-agent --machine <eval-machine-id>
curl -fsS "https://<sprite-url>/healthz" | jq '.jobs'
```

`http=202` confirms the trigger was accepted. Check the Sprite service logs
for `eval job finished` and the count of return rows written (`evaluated`); a
successful job can write zero rows if no new trading horizons are available.

### Poll verification

```bash
fly machine list -a outsiders-agent
fly logs -a outsiders-agent --machine <id>
curl -sS "https://<sprite-url>/healthz" | jq '.jobs'
```

The `jobs.last_reason` field must become `external` at every run. It must be read
right after an execution: `jobs` is kept in memory, so a restart of the
service on the Sprite resets it (the counts in `db` remain). The `/admin` console
also shows `jobs.last_poll_at_by_reason`, that is the last poll per
source: `external` (cron), `telegram` (`/check_now`) and `internal` (scheduler
in the process).

## Telegram webhook

Equivalent manual setting:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<sprite-url>/telegram/webhook",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
    "allowed_updates": ["message"]
  }'
```

In practice it is not needed: `TELEGRAM_WEBHOOK_URL` registers the webhook at startup.

Verification:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

## Limitations

- One writer job per process: poll, evaluation and historical capture share an admission slot.
- The lock is in-process; for multiple instances a Postgres advisory lock is needed.
- With the Sprite paused, the Telegram webhook wakes it up; long polling does not.
- The Task does not create work: it only keeps the Sprite awake during work.
- An Atom gap may delay processing until daily index reconciliation.
