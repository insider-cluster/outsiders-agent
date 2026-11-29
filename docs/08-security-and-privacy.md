# Security and privacy

## Data processed

Outsiders uses **public data**. Form 4 communications are SEC filings
accessible to anyone. Insider names, roles, amounts and dates are public
information by law.

| Data | Nature | Where it lives |
|---|---|---|
| Raw Form 4 | public | not stored in full, only normalized fields |
| Purchases and sales | public, derived | SQLite (mock/tests) or Supabase Postgres (production) |
| Signals | derived, public | same database and Telegram |
| Valuations | derived, synthetic in mock | same database |
| Tokens and keys | secrets | `.env` or Sprites connectors |
| Logs | operational | stdout and `/.sprite/logs/` |

We do not process users' personal data: there are no accounts, emails, payments
or profiles. If a PWA with login arrives in the future, this section will have
to be rewritten before launch.

## Secrets

These are secrets:

- `ADMIN_PASSWORD`;
- `TELEGRAM_BOT_TOKEN`;
- `LLM_API_KEY`;
- `EXA_API_KEY`;
- `SEC_USER_AGENT` in the email part, which is a personal contact;
- the content of `.env`;
- the database, which contains only public data but can reveal the strategy.

These are not secrets but must be handled with care:

- connector connection ids, which do not work without a policy but must not be
  published;
- the Sprite URL, if it is public;
- the Telegram channel name.

Rules:

- `.env` is never committed, it is in `.gitignore` and has `600` permissions on
  the Sprite;
- `.env.example` contains only empty keys and default values;
- no token appears in README, documents, tests, fixtures or commit messages;
- no token is passed to `sprite-env services create --env`, because the
  service definition is readable;
- logs do not print URLs with tokens, authorization headers or the body of
  provider responses.

The logger redacts keys that contain `token`, `secret`, `password`,
`authorization`, `api_key` or `user_agent`. It is a partial defense: it does not
replace the discipline of not logging certain values.

## Threat model

### Public URL

If the status page is public, anyone can read the signals. There is no personal
data, but the channel becomes a free preview. That is acceptable for the demo.
If the content is paid in the future, the URL must become private again or be
protected by authentication.

The public status page is read-only. There are no forms, uploads or logins. The
page reads `/healthz` and `/api/signals`; the only user input is the `ticker`
and `kind` filter, passed to parameterized queries. `/healthz` does expose
detection thresholds, scheduler state and connector status: that is operational
metadata, not credentials.

The API also has `POST /api/feedback/apply`, which applies feedback for
evaluations already stored in the database. It is idempotent, cannot create
signals and does not accept arbitrary weights, but it is a write endpoint and
should be protected if the public URL is exposed to untrusted traffic.

The `/admin` console is separate and protected by HTTP Basic with `ADMIN_USER`
and `ADMIN_PASSWORD`. If `ADMIN_PASSWORD` is empty, both the page and the
`/api/admin/*` APIs respond `503`: there is no open default. Credential
comparison uses hashes and `timingSafeEqual`. Admin APIs expose counters,
reasons and message text, never tokens, gateway URLs or environment variables.
The historical replay is the main write action: it requires authentication, is
serialized with the scheduler and does not send to Telegram unless `deliver` is
explicit.

### XSS

The status page and the admin console build the DOM with `textContent`, not with
`innerHTML`. SEC links are accepted only if they start with
`https://www.sec.gov/`. The
Content-Security-Policy blocks external resources and restricts scripts and
styles to the origin, with `unsafe-inline` required for the single file.

The Telegram message uses `escapeHtml` on text and attributes. News headlines
are untrusted input and are always escaped.

### SQL injection

All queries use prepared statements and parameters. API filters are never
concatenated into the SQL. The schema has no dynamic input.

### Prompt injection

The model receives structured data and news headlines. A headline could contain
malicious instructions. The prompt says to use only the data and not to invent,
but the real defense is architectural:

- the model has no tools and cannot call APIs;
- it cannot change the rules, the `event_id`, the amounts or the dates;
- the priority it proposes is validated and clamped by the code;
- its output is escaped and published as text;
- if the model fails, the deterministic fallback is used.

For a public version, a content filter and a length limit will also be needed.

### Denial of service

There is no rate limit on the APIs. With a public URL, an actor can open many SSE
connections or hammer `/api/signals`. The query is limited to 200 rows and makes
no external calls, so the risk is contained. Before a public launch, add:

- a per-IP limit;
- timeouts on SSE connections;
- a short HTTP cache;
- monitoring of the number of clients.

### Telegram abuse

The bot can write only to the configured channel. If the token is stolen, whoever
holds it can send messages in the bot's name. Remedy: revoke it from BotFather and
issue a new token. The webhook is protected by `TELEGRAM_WEBHOOK_SECRET`; when the
webhook is not configured, the bot uses long polling. Commands are answered only
in authorized chats.

### Connectors

Provider tokens do not live on the Sprite. The gateway applies the credential
after identifying the Sprite. The policy is deny by default. Recommendations:

- a dedicated name prefix, for example `outsiders-`;
- the label `app:outsiders-agent`;
- a minimal per-provider allow-list;
- no "allow all" access except for a temporary demo;
- immediate revocation from the dashboard if a Sprite is compromised.

A connection id is not a credential, but it must not be published: together with
an authorized Sprite it can be used to consume quota.

### Supply chain

Production dependencies:

- `hono`;
- `zod`;
- `fast-xml-parser`;
- `pg`.

Development dependencies: TypeScript, the Node types and the `pg` types. The
lockfile is committed and the deploy uses `npm ci`. There are no `postinstall`
scripts, native binaries or exotic packages. Run `npm audit` and update
carefully.

### Network

In real mode the process contacts:

- `www.sec.gov` for Form 4 filings;
- `api.telegram.org` or the Sprites gateway;
- `api.sprites.dev` for the connectors;
- `query1.finance.yahoo.com` for prices;
- the Supabase pooler host for Postgres;
- the configured LLM endpoint.

There are no calls in mock mode. If you want to restrict egress, these are the
hosts to allow.

## Repository confidentiality

The `insider-cluster/outsiders-agent` repository is **public**. Never commit
`.env`, tokens, connection ids, gateway URLs with credentials or database dumps.
The `.gitignore` covers `.env`, `data/`, `dist/` and `.tmp/`.

- Keep credentials in the Sprite's `.env` and in the Sprites connectors.
- Do not put secrets in issues, screenshots or commit messages.
- If an archive is shared, exclude `.env`, `data/`, `dist/` and `.tmp/`.
- If a secret is committed by mistake, rotate it first, then clean the history.

The public status page does not reveal the organization or the connectors beyond
the provider name.

## Synthetic data

In mock mode the signals are fictitious. The status page says so in the footer
and the `synthetic` field is true in the payload. Synthetic valuations are
labeled `source: "synthetic"`. They must not be presented as real results.

## Retention

- The database grows by a few kilobytes per signal. There is no automatic
  expiry.
- Signals can be deleted from Supabase in production or from the SQLite file in
  mock/local mode.
- Telegram keeps messages according to its own rules.
- Sprite logs stay in `/.sprite/logs/services/` and can be rotated or deleted.
- Sprites checkpoints include the filesystem and therefore `.env`; the Supabase
  database is external. Treat checkpoints as sensitive and delete them when no
  longer needed.

## Incident reporting

1. Revoke the Telegram token from BotFather.
2. Revoke or rotate the provider key in the Fly.io dashboard.
3. Disable the connector policy or delete the connection.
4. Stop the service with `sprite-env services stop outsiders-agent`.
5. Check the logs for anomalous access.
6. Rotate any other keys present in `.env`.
7. Restart with new credentials and check `/healthz`.
8. If the repository is involved, check the Git history and the collaborators.

## Compliance and limits

- We are not a financial advisor and we do not give operational advice.
- Every message includes a disclaimer.
- The data is public, not privileged information.
- We do not collect users' personal data.
- We do not guarantee parsing accuracy: the SEC link is always present.
- Valuations are historical measures, not forecasts.

## License and use

The code is MIT. SEC data follows SEC rules. The Outsiders name and the Telegram
channel belong to the project. Do not use the bot for spam, selling signals or
return promises.
