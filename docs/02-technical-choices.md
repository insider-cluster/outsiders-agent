# Technical choices

The decisions listed here are already made. The document explains the reasoning,
it does not reopen the choice.

## TypeScript on Node 24

### Why

- Node 24 is already installed on every Sprite, so there is no runtime to add to
  the image or to update by hand.
- A single language covers the HTTP server, agent loop, parser, evaluations and
  the future web interface. Today's status page is plain HTML, but a PWA would
  reuse the same types and the same API.
- TypeScript strict makes the boundaries between SEC data, signal payload and
  HTTP responses explicit. With `noUncheckedIndexedAccess` array accesses are
  checked, which is useful when parsing external documents.
- `node:sqlite` is built in, so no native driver or database service is needed.
- Hono is a small library, based on the standard `Request` and `Response`. Tests
  can call `app.fetch()` without opening a port.
- The official SDKs and the Sprites connector tools are available in JavaScript,
  and the event-driven execution model fits polling, retry and SSE streams well.

### Comparison

| Criterion | TypeScript / Node 24 | Python | Java |
|---|---|---|---|
| Runtime on the Sprite | already present | already present | present but heavier |
| Cold start | fast | fast | slower and more memory |
| Types | structural, strict, excellent for JSON | dynamic, optional typing | nominal, verbose |
| SEC/XML ecosystem | good | very good | good |
| Data analysis | adequate | better | adequate |
| HTTP server | Hono, tiny | FastAPI, mature | Spring, heavy |
| Built-in SQLite | yes, `node:sqlite` | yes | external driver |
| A single language for web and server | yes | no | no |
| Reuse of existing code | concepts, not files | concepts, not files | concepts, not files |
| Testing without a framework | `node:test` | pytest | JUnit |
| Operational cost | low | low | high |

Python would be the natural choice for a data-heavy project, and indeed the
reference implementations are in Python. Here, however, the load is mostly I/O,
parsing and orchestration: pandas or local models are not needed. The advantage
of having a single runtime already present, shared types and an immediate deploy
weighs more. The existing Python code remains the source of the rules, not a
dependency to import: the two repositories are separate by choice.

Java does not bring proportionate advantages. A JVM on a Sprite means more
memory, slower startup and a second ecosystem to manage for a service that runs a
few queries and a few HTTP calls.

### Accepted risks

- **Runtime types**: TypeScript does not validate external data. Zod validates
  the configuration, the XML parser defends against malformed documents and the
  rules check the required fields.
- **Numbers**: SEC values are floats. For a signal they are fine; for accounting
  a decimal type would be needed.
- **Data libraries**: if serious backtesting were needed in the future, a Python
  service could be added without rewriting the parser or the server.

## Hono and a minimal Node adapter

Hono offers routing, JSON, HTML and in-memory tests. It does not include a Node
server, but the needed adapter is just a few dozen lines: it converts
`IncomingMessage` into `Request`, calls `app.fetch()` and rewrites the response,
streaming included. Avoiding `@hono/node-server` keeps the production dependency
list at four packages (`hono`, `zod`, `fast-xml-parser`, `pg`).

Express or Fastify would have added surface and middleware without solving
anything specific. For SSE and JSON the standard web objects are enough.

## Built-in SQLite

`node:sqlite` is available in Node 24 and requires no compilation. The database is
a file inside the Sprite, therefore:

- it survives pause and wake-up;
- it can be copied or inspected with `sqlite3`;
- it requires no external service, tunnel or password;
- it is consistent with a single writing process.

Limits: a single writer and no replica. With a personal agent they are not
relevant. If the product had more users or more pollers, moving to Postgres
would be the first intervention, together with separating ingestion from
publication.

There is no ORM. The schema is small and the queries are few; explicit SQL makes
clear what happens and makes the tests predictable.

## Tests with `node:test`

No additional framework. The tests cover the rule thresholds and the Form 4
parser, plus the agent pipeline, the API, the admin surface and the connectors.
The XML fixtures are versioned. No test uses the network or credentials.

## Telegram as the main channel

### Why

- The project already publishes to a Telegram channel. There is no frontend to
  host, no domain to buy and no app to get approved.
- It works on mobile, desktop and web without installation.
- The channel is already public, so anyone can open it and see a real signal, not
  a screenshot.
- HTML formatting is enough for priority, amounts, reasons and SEC links.
- Deduplication and the 4096-character split are already a solved problem in the
  reference.

### Limits

- 4096 characters per message, handled with splitting on lines.
- Rate limit and the need for a bot that administers the channel.
- No per-user access control: whoever is in the channel sees everything.
- No rich interaction, filters or personal watchlists.

## Read-only status page

The status page serves two purposes: to prove that the service is alive and to
give a public URL for the demo. It has no login, does not write and does not
expose configuration. It is an HTML file without a framework, served by the same
process.

## Why a PWA is deferred

A PWA would be the right choice for a product with paying users, but today it
would introduce costs higher than the benefits:

- **Authentication**: an OAuth provider, sessions, account recovery and
  deletion handling would be needed.
- **Push**: web notifications require a service worker, permissions, VAPID keys
  and a backend for the subscriptions. Telegram already provides them.
- **Hosting and domain**: the PWA would have to be served from a stable domain,
  with TLS, CDN and monitoring. The Sprite alone is not meant as a public
  frontend.
- **Personal data**: a PWA with accounts requires consent, privacy policy,
  retention and deletion. Today we only handle public SEC data.
- **Security surface**: login, per-user APIs, upload, local state. Every piece
  has to be designed and tested.
- **Time**: project time is better spent on rules, connectors and the demo than
  on a frontend that is not yet validated.

### What would justify a PWA

A PWA becomes reasonable when at least one of these conditions is met:

- users willing to pay or to register for filters, watchlists and history;
- an explicit request for push notifications with deep links and per-ticker
  preferences;
- the need for charts, comparison with SPY and interactive backtesting;
- the need for a personalized feed, not a single channel;
- compliance or consent constraints that require a direct relationship with the
  user;
- metrics showing that Telegram is the bottleneck, for example user loss or the
  impossibility of measuring retention.

In that case the PWA would reuse the existing API and types. A sensible path is
Next.js or SvelteKit on Fly Machines, OAuth authentication, Postgres instead of
SQLite and web push. It is not this week's work and is not needed to demonstrate
the agent's value.

## Determinism before the LLM

The rules decide whether a signal exists. The model only chooses what to
investigate, which news to keep and whether to alert, watchlist or stay silent.
It cannot change thresholds, amounts, dates, URLs or the `event_id`. If the model
is down, slow or answers badly, the pipeline continues with deterministic
ranking and thresholds. This makes the system testable and prevents a
hallucination from becoming a signal.

## What it is not

- It is not a financial advisor.
- It is not a trading engine.
- It is not a multi-user service.
- It is not a backtesting platform.
- It is not a PWA.
