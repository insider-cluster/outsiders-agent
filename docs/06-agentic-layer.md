# Why the agentic layer is a differentiator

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

The external Fly Machine triggers [return evaluation after market close](13-scheduler-polling.md#after-close-evaluation-machine).
Mock-mode results are synthetic.
