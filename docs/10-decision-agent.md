# Decision agent

This page describes the layer above the deterministic rules. The rules still
decide **whether** an event exists; the agent decides **what to dig into, which
news to use, what to alert and how to update the weights**.

The principle is simple:

- numbers and facts come from the code and from the SEC;
- the model adds judgement, not data;
- every structured model response is JSON validated with Zod;
- if the model is missing, times out or returns invalid JSON, there is always a
  deterministic fallback;
- no financial advice, no price targets, no invented data.

## Flow

```text
Form 4
  │
  ▼
deterministic rules (cluster / single large purchase)
  │
  ▼
candidates (pending)                         ← new table
  │
  ▼
triage  ── LLM or ranking by weighted_score
  │         ├── rejected  → final state, never proposed again
  │         └── selected
  │
  ▼
planQueries  ── LLM or ticker/issuer template
  │
  ▼
Exa searchQueries (max 3, timeout per query)
  │
  ▼
selectRelevant ── LLM or keyword match
  │
  ▼
news_items (dedupe by event_id + URL)
  │
  ▼
decision ── LLM with confidence guard or score thresholds
  │
  ├── alert     → signals.status='alert'     → Telegram → eval → feedback
  ├── watchlist → signals.status='watchlist' → no delivery → eval → feedback
  └── silence   → no signal                 → decision recorded only
  │
  ▼
correlation_state updated for every terminal outcome
```

`runPoll()` drains the candidates left over from a previous cycle, processes the
new EDGAR batch and calls `triagePending()` at the end. The existing `running`
flag prevents overlaps between poll and triage.

## Tables and migrations

| Table | Content |
|---|---|
| `candidates` | `event_id` PK, `SignalEvent` payload, `base_score`, `weighted_score`, `reason_codes`, `accession`, state, timestamp |
| `news_items` | selected news, PK `(event_id, url)` |
| `agent_decisions` | per-stage audit: `triage`, `news`, `final` |
| `weights` | one weight per `reason_code`, with `samples` |
| `weight_history` | old value, new value, event, horizon, excess return |
| `feedback_applied` | PK `(event_id, horizon)`, makes the feedback idempotent |
| `signals` | new column `status TEXT NOT NULL DEFAULT 'alert'` |

The `signals.status` migration is idempotent in both backends: SQLite reads
`PRAGMA table_info(signals)`, Postgres uses
`ALTER TABLE signals ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'alert'`.
Signals that already exist stay `alert`.

`candidates` uses `INSERT OR IGNORE`: the same `event_id` is not reinserted,
even if it had previously been discarded.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_ENABLED` | `true` | enables triage and decision; `false` restores the legacy behavior |
| `AGENT_TRIAGE_TOP_K` | `5` | maximum number of candidates examined per cycle |
| `AGENT_TRIAGE_MAX_CANDIDATES` | `20` | candidates passed to the model in one call |
| `AGENT_MIN_SCORE` | `45` | triage fallback threshold |
| `AGENT_ALERT_MIN_CONFIDENCE` | `65` | below this confidence an alert becomes watchlist |
| `AGENT_WATCHLIST_MIN_CONFIDENCE` | `40` | below this confidence everything becomes silence |
| `AGENT_FEEDBACK_ENABLED` | `true` | enables learning from returns |
| `AGENT_FEEDBACK_HORIZON` | `20` | horizon used for the feedback |
| `AGENT_FEEDBACK_MIN_SAMPLES` | `1` mock / `5` real | below this threshold the weight does not change the ranking |
| `AGENT_LEARNING_RATE` | `0.05` | maximum size of an update |
| `AGENT_WEIGHT_MIN` | `0.5` | lower clamp of the weights |
| `AGENT_WEIGHT_MAX` | `2.0` | upper clamp of the weights |

With `AGENT_ENABLED=false` the rules immediately insert an `alert` candidate,
enrich the signal as before, deliver it and update the correlation state. It
exists for compatibility and for tests of the legacy path.

## JSON contracts

### Triage

Compact input, at most 20 candidates: id, ticker, issuer, type, scores,
reason codes, number of insiders, total value and top reasons.

```json
{
  "selected": [
    { "candidate_id": "abc...", "expected_value": 85, "reason": "..." }
  ],
  "rejected": [
    { "candidate_id": "def...", "reason": "..." }
  ]
}
```

Validation:

- every `candidate_id` must exist;
- ids are unique and cannot appear in both lists;
- the selection is sorted by `expected_value` and cut to
  `AGENT_TRIAGE_TOP_K`; any excess becomes `rejected`;
- if no valid id survives, the fallback is used.

### Query

```json
{ "queries": ["ACMR insider buying SEC Form 4", "Acme Robotics insider buying"] }
```

At most 3 queries, each under 120 characters, deduplicated. The fallback uses the
ticker, the issuer and the strings `insider buying` / `SEC Form 4`.

### News filter

The model receives up to 10 results with index, headline, snippet, source and
date. It receives no URLs to invent: it can only cite the supplied indexes.

```json
{
  "relevant": [
    { "index": 0, "relevance": 92, "reason": "..." }
  ],
  "dropped": [
    { "index": 1, "reason": "..." }
  ]
}
```

Nonexistent indexes are ignored, duplicate URLs are dropped, and at most 3
results are kept. If no index is valid, the keyword match between
headline/snippet and ticker, issuer, insider names is used.

### Final decision

```json
{
  "action": "alert",
  "priority": "HIGH",
  "confidence": 80,
  "rationale": "Cluster of three insiders with purchases declared to the SEC; the data must be verified on the filing."
}
```

`rationale` is in English, at most 400 characters, and can use only the supplied
data. `priority` is `HIGH`, `MEDIUM` or `LOW`.

## Decision thresholds and fallback

Order of the guards:

1. the model proposes `action`, `priority`, `confidence`, `rationale`;
2. if `action=alert` and `confidence` is below `AGENT_ALERT_MIN_CONFIDENCE`, the
   action becomes `watchlist` and the rationale records the downgrade;
3. if `confidence` is below `AGENT_WATCHLIST_MIN_CONFIDENCE`, the action becomes
   `silence`;
4. a watchlist cannot stay `HIGH`: it drops to `MEDIUM`; silence is always
   `LOW`.

Deterministic fallback when the model is absent, times out or returns invalid
JSON:

| `weighted_score` | action | priority |
|---|---|---|
| `>= 70` | `alert` | `HIGH` |
| `>= 45` | `watchlist` | `MEDIUM` |
| `< 45` | `silence` | `LOW` |

The fallback confidence equals the weighted score and the rationale is
`deterministic fallback: weighted score X/100; alert threshold 70, watchlist 45.`

## Decision example

From the offline demo (`npm run demo:agent`):

```text
ACMR   alert      HIGH    conf=80
       mock: base score 85, weighted 85. The judgement uses only the
       supplied data and must be verified on the SEC filing.

NOVA   watchlist  MEDIUM  conf=60

ORBT   watchlist  MEDIUM  conf=60

VRTX   silence    LOW     conf=30
```

The HELX candidate is discarded already in triage. Candidates that are not
selected move to `rejected` and the same `event_id` is not proposed again.

## Weights from returns

The stable `reason_codes` are:

| Code | Deterministic condition |
|---|---|
| `cluster` | insider cluster |
| `single_big` | significant single purchase |
| `top_role` | CEO, CFO, president, chair |
| `first_buy_12m` | first purchase in at least 12 months |
| `stake_jump` | personal stake increased |
| `price_drop` | purchase after a drop in the stock |
| `big_trade` | purchase above the monetary threshold |

The English strings shown to the user do not change.

The weighted score is:

```text
factor = average of the reason_code weights (1.0 if there are no codes)
weighted_score = clamp(round(base_score * factor), 0, 100)
```

The weights are bounded between `AGENT_WEIGHT_MIN` and `AGENT_WEIGHT_MAX`.

For every valuation not yet applied, with horizon `AGENT_FEEDBACK_HORIZON`, for
`alert` and `watchlist` signals:

```text
delta = clamp(excess_pct * 10, -1, 1) * AGENT_LEARNING_RATE
new   = clamp(old + delta, AGENT_WEIGHT_MIN, AGENT_WEIGHT_MAX)
```

`excess_pct` is stored as a fraction (`0.08` = +8%), so the normalized value is
`excess_pct * 10`, clamped to `[-1, 1]`. The pair `(event_id, horizon)` is
marked in `feedback_applied`: the same valuation is never applied twice.
`weight_history` keeps every change and `weights.samples` counts how many
valuations contributed.

Below `AGENT_FEEDBACK_MIN_SAMPLES` the weight is still updated and recorded, but
the ranking factor stays `1.0`. This is a deliberate choice: it prevents one or
two random returns from changing the order of the candidates. The default is 1
in mock to show the effect immediately and 5 in real mode to reduce the noise.

The weights influence the ranking of the candidates and the priority chosen by
the deterministic fallback. They do not change detection: the rules still decide
whether an event is a cluster or a large purchase.

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/decisions?limit=50&action=alert&stage=final` | decision audit, filterable |
| GET | `/api/weights` | value, samples and last update per code |
| POST | `/api/feedback/apply` | applies the feedback immediately; optional body `{"horizon":20}` |

The status page has an **Agent decisions** section with action, priority,
confidence, rationale and a link to the SEC filing.

## Known limits

- **Heuristic weights**: the learning signal is a realized excess return, not a
  causal truth. A higher weight does not mean a reason is "true", only that it
  has historically accompanied better returns in the sample.
- **Overfitting risk**: with few samples the weights can chase noise. That is
  why the minimum sample threshold and the clamp exist.
- **Valuations not available immediately**: 20 trading days take weeks of
  calendar time; until then the feedback has no effect on the ranking.
- **Dependence on the model only for judgement**: the model does not compute
  scores, totals, dates or URLs. If it is missing, the flow continues with the
  deterministic thresholds.
- **News quality**: Exa may return off-topic results or ambiguous headlines. The
  filter reduces the noise but is not an editorial check.
- **Prompt injection**: news headlines are untrusted input. The prompt forbids
  following instructions contained in the results and the code accepts only
  indexes and structured JSON.
- **Cost and latency**: every selected candidate can generate a query planning
  call, a news filter call and a decision call, in addition to Exa. The timeouts
  and the `AGENT_TRIAGE_TOP_K` cap limit the cost per cycle.
- **No financial advice**: the decisions describe public data and are not
  operational recommendations.
