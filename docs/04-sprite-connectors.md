# Sprite Connectors

## How a connector works

A Sprites connector keeps a credential in the Fly.io organization and applies it
to the requests that arrive from the gateway. The Sprite never sees the token: it
only knows the gateway URL and the connection id.

Three elements:

1. **credential**: OAuth, provider key, or provider managed by the plan;
2. **access policy**: which Sprites can use it and which paths they can call,
   with a default deny;
3. **gateway**: `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/`.

The request leaves the Sprite without an `Authorization` header. The gateway
identifies the Sprite, checks the policy and forwards to the provider with the
correct credential.

This is why the repository contains no keys and why `.env.example` only has
placeholders and non-sensitive defaults. A connector without a policy cannot be
used by any Sprite.

## Which connectors Outsiders uses

| Connector | Use | Required | State without configuration |
|---|---|---|---|
| Pinecone | memory of similar signals | no | no-op |
| Exa | news about the ticker | no | no-op |
| Ollama | model for triage, news and decision | no | deterministic fallback |
| Telegram | signal delivery | no | simulated delivery in mock |
| Custom API | alternative for Telegram | no | disabled |

Pinecone and Exa are Sprites connectors and are integrated in the code. Telegram
is the main channel, but it is not in the list of first-party connectors: it is
covered further below.

## Pinecone

### Why

When a new cluster arrives, it is useful to know whether the agent has already
seen a similar signal. Pinecone stores one vector per signal and returns the
nearest ones. The Telegram message shows the "Already seen" section.

### Configuration

The code supports two ways.

#### A. Direct Pinecone (recommended locally)

1. Create an account at <https://app.pinecone.io>.
2. Create a project and a **classic vector** index:
   - name: `outsiders-signals`;
   - dimension: **64**;
   - metric: `cosine`;
   - type: serverless.
   The embedding of this scaffold is a deterministic 64-dimension hash, not an
   embedding model. Do not use "integrated embedding" mode: the code already
   sends the vectors.
3. In the Pinecone console open **API Keys** and copy the project key.
4. On the index page copy the **index host**, of the form
   `outsiders-signals-xxxx.svc.<region>.pinecone.io`.

Variables:

```env
PINECONE_API_KEY=<api key>
PINECONE_HOST=outsiders-signals-xxxx.svc.<region>.pinecone.io
PINECONE_INDEX=outsiders-signals
```

The code calls directly:

```text
https://<PINECONE_HOST>/query
https://<PINECONE_HOST>/vectors/upsert
```

with the `Api-Key` header.

#### B. Pinecone through the Sprites gateway (used on the Sprite)

1. In the Fly.io dashboard open the organization, then **Sprites**,
   **Connectors**, **Add connection**.
2. Choose Pinecone and copy the **connection id**.
3. Set the access policy. Recommended: name prefix `outsiders-` or a dedicated
   label for the Sprite.
4. Recommended allow-list:
   - `/indexes/*/query`
   - `/indexes/*/vectors/upsert`

```env
PINECONE_CONNECTION_ID=<connection id>
PINECONE_INDEX=outsiders-signals
SPRITES_GATEWAY_URL=https://api.sprites.dev/v1/gateway
```

The URL used by the code is:

```text
<SPRITES_GATEWAY_URL>/pinecone/<connection_id>/indexes/<index>/query
<SPRITES_GATEWAY_URL>/pinecone/<connection_id>/indexes/<index>/vectors/upsert
```

The exact data plane path depends on how the connector is configured. Check it
on the connector page or with the Gateway Playground before considering it final.
If there is an error the signal is still delivered: memory is an enrichment, not
a requirement.

### What is stored

Only non-sensitive metadata: ticker, type, score and generation date. The signal
text is not sent as free content, but it contributes to the hash vector.

## Exa

### Why

A recent news item helps to understand whether the purchase is isolated or part
of a larger event. Exa returns at most three results, used as links in the
message.

### Configuration

On the Sprite use the connector; locally the direct API key is enough:

1. Create an account at <https://dashboard.exa.ai>.
2. Open <https://dashboard.exa.ai/api-keys> and create a new API key.
3. Set `EXA_API_KEY` and leave `EXA_CONNECTION_ID` empty.

```env
EXA_API_KEY=<api key>
```

The code calls `https://api.exa.ai/search` with the `x-api-key` header.

Alternatively, on a Sprite you can use the connector:

1. Add Exa among the connectors and copy the connection id.
2. Policy: same name prefix or Sprite label.
3. Recommended allow-list: `/search`.
4. Set `EXA_CONNECTION_ID`.

```env
EXA_CONNECTION_ID=<connection id>
```

The code calls:

```text
<SPRITES_GATEWAY_URL>/exa/<connection_id>/search
```

For a local test outside the Sprite, `EXA_API_KEY` is also supported, which sends
the `x-api-key` header to `https://api.exa.ai/search`. Do not use it on the
Sprite: it would negate the advantage of the connector.

Search is no longer a single fixed query. For each selected candidate the agent
asks the model for up to three queries (fallback: template with ticker, issuer
and `insider buying` / `SEC Form 4`) and runs them with `ExaNews.searchQueries()`.
Each query has an independent timeout, results are deduplicated by URL and an
error returns an empty list without stopping the pipeline. In mock mode the
connector returns deterministic `news.example.invalid` fixtures, so the demo
works without network.

The results then go to the news filter: the model only sees index, title,
snippet, source and date, it cannot invent URLs, and at most three results
become `news_items`. In fallback the filter uses a keyword match between
title/snippet and ticker, issuer, insider names.

## Ollama

### Why

The model adds context and judgement. It can choose which candidates to
investigate, propose search queries, filter news and propose the final action. It
cannot change the rules.

The deployed Sprite uses an **online OpenAI-compatible endpoint** (for example
OpenCode Go) through `LLM_BASE_URL` and `LLM_API_KEY`. The Ollama connector below
is an optional first-party path; both feed the same client.

### Configuration

1. Add the Ollama connector with the Ollama Cloud key.
2. Copy the connection id.
3. Recommended allow-list: `/api/chat`.
4. Set provider, connection id and model.

```env
LLM_PROVIDER=ollama
OLLAMA_CONNECTION_ID=<connection id>
LLM_MODEL=deepseek-v4.1-flash
```

The URL is:

```text
<SPRITES_GATEWAY_URL>/ollama/<connection_id>/api/chat
```

Alternatively you can use any OpenAI-compatible endpoint:

```env
LLM_PROVIDER=openai
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=<key>
LLM_MODEL=gpt-4.1-mini
```

For **OpenCode Go** use the OpenAI-compatible endpoint and a Chat Completions
model:

```env
LLM_PROVIDER=openai
LLM_BASE_URL=https://opencode.ai/zen/go/v1
LLM_API_KEY=<OPENCODE_API_KEY>
LLM_MODEL=deepseek-v4.1-flash
LLM_SESSION_ID=outsiders-agent
```

The client automatically adds `x-opencode-session` when the base URL contains
`opencode.ai`: the Go API requires it for routing and caching. The OpenCode token
must not be committed; on the Sprite it lives in `.env` with `600` permissions.

If the model is slow, returns an error or returns empty text, the loop uses the
template explanation. The signal is never lost because of the LLM.

### JSON for triage and decision

The same client exposes `completeJson()`: it extracts the JSON even from a fenced
block, validates it with a Zod schema and makes **only one** repair attempt. If
the second attempt is also invalid, the caller uses the deterministic fallback.
Calls have explicit timeouts (15-20 seconds) and a token limit per response.

Model roles:

- triage: choose which candidates to investigate further;
- query planning: propose up to three search queries;
- news filter: choose only indexes of results already provided;
- final decision: propose alert/watchlist/silence with confidence and reason.

In mock mode the client returns deterministic fixtures and the whole flow runs
without credentials. The model never computes scores, totals, dates or URLs:
those remain the code's responsibility.

## Telegram

### Why it is not a first-party connector

The Sprites catalog includes many providers, but Telegram is not in the
first-party list. The Bot API puts the token in the URL path, not in a header:

```text
https://api.telegram.org/bot<TOKEN>/sendMessage
```

This makes the token harder to hide with a generic connector. There are two
paths.

### Path A: token in the Sprite env file

1. Create a bot with **@BotFather**.
2. Add it as an administrator of the channel.
3. Get the channel id, for example `@outsiders_segnali` or a numeric id.
4. Write the token in `.env` on the Sprite, with `600` permissions.

```env
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=@outsiders_segnali
```

The token is scoped to a single bot and is rotated from BotFather. It is
acceptable for a personal demo, but it is not ideal: anyone who gets into the
Sprite sees it.

### Path B: Custom API connector

Create a **Custom API** connector with:

- base URL `https://api.telegram.org`;
- authentication method `url_path`;
- path template that inserts `{token}` in the bot segment;
- test URL `https://api.telegram.org/bot<TOKEN>/getMe`.

Then set the full gateway URL that ends in `sendMessage`:

```env
TELEGRAM_GATEWAY_URL=https://api.sprites.dev/v1/gateway/custom_api/<connection_id>/bot.../sendMessage
TELEGRAM_CHAT_ID=@outsiders_segnali
```

The code does not add the token and does not send authorization headers. If the
connector template does not support the `bot` prefix before the token, use path A
or a small HTTP relay with the token in a header.

### Deduplication and split

The message is formatted in HTML and split on lines at 4096 characters. The
`deliveries` table records each chunk with status, message id and attempts. If
the process dies after a chunk receipt is saved, a future poll resumes from the
next unacknowledged chunk.

The text always includes the link to the SEC filing and the disclaimer. A
Telegram error is retried from the durable outbox with backoff; after the final
attempt the signal stays in PostgreSQL and on the status page.

### Commands

The bot accepts commands through the webhook when it is configured, and falls
back to long polling otherwise. It replies only to authorized chats. On startup
it registers the `/` menu with `setMyCommands`. Available commands:
`/help`, `/start`, `/status`, `/signals`, `/watchlist`, `/decisions`,
`/candidates`, `/weights`, `/config`, `/check_now`, `/ping`.

The allowlist is `TELEGRAM_ALLOWED_CHAT_IDS` (comma-separated). If it is empty
only `TELEGRAM_CHAT_ID` applies. The commands are read-only and do not change
thresholds or configuration. Details in
[`12-telegram-commands.md`](12-telegram-commands.md).

## Variables and states

| Variable | Effect |
|---|---|
| `SPRITES_GATEWAY_URL` | common base of the gateways |
| `PINECONE_CONNECTION_ID` | enables memory through the gateway |
| `PINECONE_INDEX` | index name |
| `PINECONE_API_KEY` | enables direct memory |
| `PINECONE_HOST` | host of the direct index |
| `EXA_CONNECTION_ID` | enables news through the gateway |
| `EXA_API_KEY` | direct alternative to Exa |
| `OLLAMA_CONNECTION_ID` | enables the model through the gateway |
| `LLM_PROVIDER` | `openai`, `ollama`, `disabled` |
| `LLM_BASE_URL` | OpenAI-compatible endpoint |
| `LLM_API_KEY` | local key |
| `LLM_MODEL` | model name |
| `LLM_SESSION_ID` | `x-opencode-session` header for OpenCode |
| `TELEGRAM_BOT_TOKEN` | direct Bot API |
| `TELEGRAM_GATEWAY_URL` | `sendMessage` endpoint through the gateway |
| `TELEGRAM_CHAT_ID` | destination channel |

`/healthz` reports a state for each connector:

- `ready`: configured and usable;
- `mock`: demo mode, no network;
- `disabled`: the configuration is missing;
- `error`: reserved for future integrations with an active health check.

In mock mode all network connectors are `mock` or `disabled` and the process
makes no calls.

## OAuth

Pinecone, Exa and Ollama use a provider key or a managed provider, not OAuth
consent. GitHub, if one day it were needed to open issues or make backups, would
use OAuth: you approve in the browser from the dashboard, the token is stored by
Sprites and refreshed automatically. It is not needed for this project.

## Configuration security

- Do not put tokens in `.env.example`, README, commits or log messages.
- Use a name prefix or label to restrict access to a specific Sprite.
- Enable only the necessary paths in the allow-lists.
- Rotate the key from the dashboard if a Sprite is compromised.
- The status page exposes neither gateway URLs nor credential state beyond the
  connector name.
- The logger redacts keys containing `token`, `secret`, `password`,
  `authorization`, `api_key` or `user_agent`.

## Verifying from the Sprite

After creating the connectors and granting access to the Sprite, run a test from
the Sprite console. The exact URL is on the connector page.

```bash
curl -sS "https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>"
```

If the policy is not active the response is an authorization error. If the
provider responds, the gateway has added the credential. No `Authorization`
header is needed and none should be added.

Then check the application state:

```bash
curl -sS http://localhost:3000/healthz
```

The connectors must show as `ready`, except those you chose not to configure.
