# Hacksgiving 2026 Submission

## Official requirements

From the Fly.io website:

1. build an agent that runs on a **Sprite**;
2. use **at least one Sprites connector**;
3. publish the project during the week of November 23 to 29, 2026;
4. share a demo on X, Bluesky, LinkedIn or Reddit, tagging `@flydotio`;
5. submit the form with a link to the code, a link to the demo and one or two
   sentences explaining what the agent does;
6. comply with the Fly.io terms of service.

The connector requirement is satisfied by Pinecone or Exa, as long as they are
configured and visible in the demo. Telegram is the delivery channel; it does
not replace the connector.

## Why the agentic layer is a differentiator

Most projects that read Form 4 stop at a rule and a message. Outsiders has an
explicit and verifiable decision layer:

- the rules produce **candidates**, not automatic publications;
- a triage chooses what to investigate and discards the rest persistently;
- Exa is used with planned queries and a news filter that does not invent URLs;
- the final decision is **alert**, **watchlist** or **silence**, with a
  confidence guard and a deterministic fallback;
- realized returns update transparent weights, with history, clamp and
  idempotency;
- every stage is recorded in `agent_decisions` and visible on the status page.

This shows an agent that does not limit itself to calling a model: it uses the
model for judgment, keeps the numbers in the code and knows what to do when the
model is missing. In mock mode the whole flow is reproducible without
credentials with `npm run demo:agent`.

## Deadline

The official deadline is **Sunday, November 29, 2026 at 23:59 PST**. In Italy:

- **Monday, November 30, 2026, 08:59 CET**;
- **Monday, November 30, 2026, 07:59 UTC**.

Anyone living in another time zone must convert from PST, which in November is
UTC-8. Do not wait until the last minute: the form may require access to the
repository or verification of the demo.

## What to submit

### Code link

The repository stays private in the `insider-cluster` organization. Do not
create a public repository without explicit approval.

Since the judges must be able to open the code, choose one of these options and
write it in the form:

- invite the GitHub accounts indicated by the organizers as read-only
  collaborators;
- attach an archive of the repository with the same Git history, if the form
  allows it;
- ask the organizers which channel they prefer for a private repository;
- only with approval, publish a sanitized mirror without `.env`, database or
  secrets.

Do not put tokens, gateway URLs with connection ids or credentials in the form
text.

### Demo link

The demo can be:

- the public URL of the Sprite, with `--url-auth public` enabled;
- a 90-second video;
- both.

A video is recommended because the Sprite URL may require authentication and
because the Telegram channel may not be reachable by the judges. Show:

1. the status page with the mock signals and the **Agent decisions** section;
2. the `npm run demo:agent` command: five candidates, triage, news, decisions
   and weights before/after;
3. the `npm run demo` command and the Telegram payload;
4. the real Telegram channel with a message;
5. `/healthz` with the connectors `ready`, `/api/decisions` and `/api/weights`;
6. the connectors section of the Fly.io dashboard, without showing keys.

The script is in [`09-demo-script.md`](09-demo-script.md).

### Description

One or two sentences, for example:

> Outsiders Agent reads SEC Form 4 filings, turns insider purchases into
> candidates, triages them, searches and filters news with Exa, then decides
> whether to alert, watchlist or stay silent. Only alerts go to Telegram. It
> runs on a Sprite, uses the Pinecone and Exa connectors and updates the weights
> of the reasons with realized returns against SPY.

Adapt the sentence to the connectors you actually show.

## Pre-submission checklist

### Product

- [ ] `npm run typecheck` passes.
- [ ] `npm test` passes.
- [ ] `bash scripts/smoke.sh` passes.
- [ ] `npm run demo` prints two signals.
- [ ] `npm run demo:agent` shows 4 selected, 1 discarded, 1 alert, 1 watchlist
      and 1 silence, weights before/after and a second run without duplicates.
- [ ] `/healthz` responds with `status: ok`.
- [ ] `/api/signals` contains at least two signals in mock.
- [ ] `/api/decisions?stage=final` contains the agent's decision.
- [ ] `/api/weights` exposes the seven reason codes.
- [ ] The status page opens on mobile and shows the decisions.
- [ ] The Telegram channel receives a real message, if configured.
- [ ] The signal has an SEC link, priority, reasons and disclaimer.
- [ ] The long message is split correctly.

### Sprite and connectors

- [ ] The Sprite exists and is reachable.
- [ ] The `outsiders-agent` service is `running`.
- [ ] The service has `http_port` 3000.
- [ ] At least one connector is `ready` in `/healthz`.
- [ ] The connector page shows the authorized Sprite.
- [ ] The policy is not "allow all" unless necessary.
- [ ] The Telegram token is not in the repository.
- [ ] `.env` has `600` permissions.
- [ ] The database is in `data/` and is not committed.

### Repository

- [ ] `git status` is clean.
- [ ] There are no `.env`, `*.db`, `dist/` or `node_modules/` tracked.
- [ ] `git log` shows small, readable commits.
- [ ] The README explains the mock and the demo.
- [ ] The license is present.
- [ ] The documentation is in English.
- [ ] The code and logs are in English.
- [ ] The repository is private and access for the judges has been agreed upon.

### Delivery

- [ ] Post published on at least one platform with the `@flydotio` tag.
- [ ] Link to the post saved.
- [ ] Video uploaded and link verified in incognito.
- [ ] Form filled in with code, demo and description.
- [ ] Time zone double-checked.
- [ ] Submission confirmation saved.

## Post text

> I built Outsiders Agent for Hacksgiving: it reads SEC Form 4 filings, turns
> insider buying into candidates, triages them, filters news with Exa, and
> decides whether to alert, watchlist or stay silent. Only alerts go to
> Telegram; weights learn from realized returns. Runs on a Sprite. Demo and code
> in the thread. @flydotio #Hacksgiving

Attach the video or the status page URL. Do not tag people who have nothing to
do with it.

## Form

Typical fields:

| Field | What to write |
|---|---|
| Name | Alberto Minetti |
| Project | Outsiders Agent |
| Description | one or two sentences, as above |
| Code | private repository plus access instructions |
| Demo | Sprite URL and/or video |
| Connector | Pinecone, possibly Exa |
| Notes | mock mode available without credentials |

If a field is not clear, fill in the part you are certain about and ask the
organizers before the deadline. Do not invent a public link that does not
exist.

## After submitting

- Keep a copy of the confirmation.
- Do not do risky deploys in the hours before the deadline.
- Leave the Sprite running and the status page reachable.
- If the URL is public, check that it does not expose secrets.
- The winners are announced on Tuesday, December 1, 2026 by email.

## Evaluation criteria

The page does not publish a detailed rubric. To maximize your chances:

- show an agent that does something real, not just a mock;
- make the Sprites connector obvious;
- show the chain candidate → triage → news → decision → return;
- explain clearly why the signal is useful;
- polish the demo, very short and with no waiting;
- keep the code readable and reproducible;
- do not overdo the financial promises.

The "Weird Uncle" prize goes to the strangest agent, not the most compliant one.
Outsiders is not meant for that: better a small, solid product.
