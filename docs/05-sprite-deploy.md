# Sprite deployment

This guide takes the repository onto a Fly.io Sprite and runs it as a service
that restarts after a pause. You need a Fly.io account and access to the
`insider-cluster/outsiders-agent` repository (public).

## 1. Prerequisites

- Node 24 on the Sprite. The Sprites standard includes it; verify with
  `node --version`.
- `sprite` CLI on your local computer.
- `insider-cluster/outsiders-agent` repository reachable.
- A Telegram channel and a bot, if you want real delivery.
- The Sprites connectors already created, if you want to use Pinecone or Exa. See
  [`04-sprite-connectors.md`](04-sprite-connectors.md).

## 2. Install the CLI and log in

```bash
curl -fsSL https://sprites.dev/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
sprite --help
sprite login
```

`login` opens the browser and connects the Fly.io account. If you work from an
environment without a browser, create a token from `sprites.dev/account` and use:

```bash
sprite auth setup --token "<org>/<org-id>/<token-id>/<value>"
```

Do not paste the token into chat, issues or repository files.

## 3. Create the Sprite

```bash
sprite create outsiders-agent
sprite use outsiders-agent
sprite info
```

`info` shows the public URL, for example
`https://outsiders-agent-<org-id>.sprites.app`, and the authentication mode. At
the beginning the URL requires membership in the organization.

Verify the runtime:

```bash
sprite exec -- node --version
sprite exec -- npm --version
```

## 4. Get the code onto the Sprite

### Option A: clone from GitHub

The repository is public:

```bash
sprite exec -- git clone https://github.com/insider-cluster/outsiders-agent.git /home/sprite/outsiders-agent
```

### Option B: local copy

If you prefer not to put keys on the Sprite, copy the repository from your local
computer. Exclude `node_modules`, `dist` and `.env`:

```bash
tar --exclude=node_modules --exclude=dist --exclude=.env --exclude=.tmp \
  -czf /tmp/outsiders-agent.tgz .
sprite file push /tmp/outsiders-agent.tgz /home/sprite/outsiders-agent.tgz
sprite exec -- bash -c 'mkdir -p /home/sprite/outsiders-agent && tar -xzf /home/sprite/outsiders-agent.tgz -C /home/sprite/outsiders-agent'
```

For subsequent updates `git pull` is more convenient.

## 5. Configure the environment

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && cp .env.example .env && chmod 600 .env'
sprite file edit outsiders-agent:/home/sprite/outsiders-agent/.env
```

Alternatively open the console and edit the file with `vim`:

```bash
sprite console
cd /home/sprite/outsiders-agent
vim .env
```

Minimum values for real mode:

```env
MOCK_MODE=false
PORT=3000
SEC_USER_AGENT=Outsiders Agent name.surname@example.com
DATABASE_URL=postgresql://outsiders_agent.<project-ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:6543/postgres
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=@outsiders_segnali
PINECONE_CONNECTION_ID=<connection id>
PINECONE_INDEX=outsiders-signals
EXA_CONNECTION_ID=<connection id>
LLM_PROVIDER=openai
LLM_BASE_URL=https://opencode.ai/zen/go/v1
LLM_API_KEY=<api key>
LLM_MODEL=deepseek-v4.1-flash
SPRITES_GATEWAY_URL=https://api.sprites.dev/v1/gateway
SCHEDULER_ENABLED=false
EVAL_ON_POLL=false
POLL_SECRET=<secret>
PUBLIC_BASE_URL=https://<sprite-url>
```

`DATABASE_URL` selects Supabase Postgres. If it is empty, real mode falls back to
`DB_PATH` and a local SQLite file.

With `SCHEDULER_ENABLED=false`, separate Fly Scheduled Machines trigger hourly
polling and return evaluation three hours after the NYSE close. See
[`13-scheduler-polling.md`](13-scheduler-polling.md) for setup.
`PUBLIC_BASE_URL` is the Sprite URL used by the schedulers and the sitemap.

The agent calls an **online OpenAI-compatible endpoint** configured with
`LLM_BASE_URL` and `LLM_API_KEY`. `LLM_PROVIDER=openai` selects the protocol, not
the vendor: OpenAI, OpenCode Go or any compatible endpoint work. The Ollama
gateway path (`LLM_PROVIDER=ollama` plus `OLLAMA_CONNECTION_ID`) remains
available but is optional. Without a base URL the pipeline still runs and uses
the deterministic fallback for triage and explanations.

`SEC_USER_AGENT` must contain a real email address. The SEC can block anonymous
clients or ones with generic User-Agents.

Do not commit `.env` or put API keys in the repository. The file is already in
`.gitignore`.

## 6. Build and verify

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm ci'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm run typecheck'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm test'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm run build'
```

The first start in mock mode is the fastest test:

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && MOCK_MODE=true PORT=3100 node dist/src/main.js'
```

Leave the process in the foreground, open a second terminal and verify:

```bash
sprite exec -- curl -sS http://127.0.0.1:3100/healthz
sprite exec -- curl -sS http://127.0.0.1:3100/api/signals
```

If you use `sprite exec` with a process that listens on a port, the CLI can do
local port forwarding. For the real service use the next step.

## 7. Create the service

A Sprites service starts at boot, restarts after a crash and receives the HTTP
traffic of the Sprite URL. The command must be an executable, the arguments are
comma-separated.

```bash
sprite exec -- bash -c 'sprite-env services create outsiders-agent \
  --cmd node \
  --args "--env-file-if-exists=.env,dist/src/main.js" \
  --dir /home/sprite/outsiders-agent \
  --http-port 3000 \
  --no-stream'
```

Notes:

- `--http-port 3000` routes the Sprite URL to port 3000. Without this flag the
  proxy uses 8080.
- Only one service can have an HTTP port.
- `--env-file-if-exists=.env` loads the file without requiring an additional
  dependency.
- Do not pass tokens with `--env`: they would end up in the service definition.

Check:

```bash
sprite exec -- sprite-env services list
sprite exec -- sprite-env services get outsiders-agent
```

Logs:

```bash
sprite exec -- tail -n 100 /.sprite/logs/services/outsiders-agent.log
```

Follow in real time:

```bash
sprite exec -- tail -f /.sprite/logs/services/outsiders-agent.log
```

## 8. HTTP exposure

The URL is the one from `sprite info`. By default it requires an organization
token. For a public demo:

```bash
sprite config update --url-auth public
```

Before making it public check that:

- `.env` is not served by any static path;
- the status page does not show secrets;
- the API exposes only public SEC data and synthetic scores;
- the Telegram channel is the intended one.

The status page is read-only and has no login. If the repository or the data
become sensitive, go back to `--url-auth sprite` and use the Sprite's access
controls.

After the demo you can restore:

```bash
sprite config update --url-auth sprite
```

## 9. Final verification

From the outside:

```bash
curl -sS "https://<sprite-url>/healthz"
curl -sS "https://<sprite-url>/api/signals"
curl -sS "https://<sprite-url>/api/events" --max-time 2
```

The first request may wake the Sprite in one or two seconds. The service starts
automatically.

On the Sprite:

```bash
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && bash scripts/smoke.sh'
```

The smoke test picks a free port, does not touch the production database and
exits on its own.

## 10. Updating

```bash
sprite checkpoint create --comment "before update"
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && git pull'
sprite exec -- bash -c 'cd /home/sprite/outsiders-agent && npm ci && npm run build'
sprite exec -- sprite-env services restart outsiders-agent
```

If something goes wrong:

```bash
sprite checkpoint list
sprite restore <version>
```

The checkpoint saves the filesystem, including `.env` and a local SQLite file. It
does not include the Supabase database used by the deployed Sprite. It is useful
before a risky change, but it does not replace a data backup.

## 11. Database backup

The deployed Sprite uses Supabase Postgres: use the Supabase dashboard or its
scheduled backups. The commands below apply only to a local SQLite fallback:

```bash
sprite file pull outsiders-agent:/home/sprite/outsiders-agent/data/outsiders.db ./outsiders.db
```

With SQLite in WAL mode, also copy `outsiders.db-wal` if the process is active,
or stop the service before copying:

```bash
sprite exec -- sprite-env services stop outsiders-agent
sprite file pull -r outsiders-agent:/home/sprite/outsiders-agent/data ./data-backup
sprite exec -- sprite-env services start outsiders-agent
```

## 12. Common problems

| Symptom | Probable cause | Fix |
|---|---|---|
| the service exits immediately | missing required variable | read the log, check `SEC_USER_AGENT` |
| `EADDRINUSE` | another process on 3000 | stop the process or change `PORT` and `--http-port` |
| `409 another service already has an HTTP port` | two services with `--http-port` | delete or modify the previous service |
| the URL shows 502 | service not listening on the right port | `services get`, then the log |
| EDGAR responds 403 | User-Agent missing or fake | set a real name and email |
| Telegram does not deliver | bot not an administrator or wrong chat id | check with `getMe` and the channel permissions |
| Pinecone 404 | different data plane path | check the connector page |
| the local SQLite fallback is empty after a restore | checkpoint older than the seed | restart in mock or rerun the poll |
| the phone does not open the URL | `--url-auth sprite` | use `public` only for the demo |

## 13. Costs and pause

The Sprite pauses when it receives no traffic. The service does not keep the
machine running by itself: it restarts on wake. The Supabase database is external
and unaffected by the pause; a local SQLite fallback stays on disk. The
Hacksgiving free plan is enough for the demo and for a few days of polling.

The backfill from the `/admin` console acquires a lease of the Task API
(`outsiders-agent-capture`, renewed every minute) before responding `202` and
releases it at the end. The Sprite therefore stays awake even with the tab
closed. The capture state is persisted in `app_state` after each day: after a
restart the console shows `interrupted` and allows resuming from the next day.
The normal polling flow uses a separate lease (`outsiders-agent-job`).
