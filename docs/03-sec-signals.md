# SEC Signals

## Form 4 in short

Form 4 is the filing that an insider of a US-listed company submits to the SEC
when they buy or sell securities of the issuer. Insiders are directors, executive
officers and shareholders above 10%.

The filing is made within two business days of the transaction. The document
contains:

- issuer, CIK and ticker;
- one or more reporting persons, with role and CIK;
- a table of non-derivative transactions, for example common stock;
- a table of derivative transactions, for example options;
- any notes, including the declaration of a 10b5-1 plan.

The most common codes:

| Code | Meaning | Handling |
|---|---|---|
| `P` | open market purchase | kept |
| `S` | open market sale | kept, does not generate a signal |
| `M` | option exercise | ignored |
| `A` | award or grant | ignored |
| `F` | tax withholding | ignored |
| `G` | gift | ignored |

Outsiders generates signals only from `P` purchases. The parser recognizes
sales, but the ingestion workflows store purchases only.

## Normalization

Parser rules, aligned with the reference ingestor:

- only **non-derivative** transactions are read;
- only the `P` and `S` codes are kept;
- the price per share and the number of shares are used, therefore
  `value = shares × price`, rounded to two decimals;
- a zero price stays zero: a market price is not invented;
- with multiple reporting persons the first is used and `(+N)` is appended to the
  name, as in the reference;
- the role is composed of executive title, director and shareholder above 10%,
  in English;
- options and the derivative table never enter the result;
- a malformed document returns an empty list, not an exception;
- the ticker `NONE` becomes an empty string.

The personal stake is computed as the change relative to the shares held before
the transaction:

```text
before = shares_after - shares (purchase)
change = shares / before × 100
```

For a sale the sign is negative and the formula uses `before = shares_after +
shares`. A purchase that increases the stake by at least 25% is a conviction
signal.

## Rulesets

Add a `YYYY-MM-DD-short-name.ts` file under `src/rules/rulesets/` to create a
version. The filename is its ID. Default-export a class implementing `Ruleset`
with a no-argument constructor, fixed thresholds, descriptions for `/admin/rules`,
and the methods `qualityMinimumCluster` and `qualitySingleTrade`. Add the version
to `src/rules/registry.ts`, which validates the ID and metadata at startup.
Select a version in `/admin/rules` or set
`ACTIVE_RULESET` as the startup default; environment variables do not override
a version's thresholds.

Operational historical analysis pins the selected version for new jobs,
including resumes. For a read-only comparison on identical stored filings, open
**Historical ruleset comparison** at `/admin/rules` or run
`node scripts/compare-rulesets.ts FROM TO [RETURN_THROUGH]`. Each version uses
separate in-memory correlation state and produces its own detection results.
An optional return cutoff adds filing-date-anchored SPY comparisons via Yahoo
Finance. The command does not change production candidates, weights, or alerts.

## Cluster rule

A cluster exists when, for the same issuer:

1. there are at least 3 distinct insiders;
2. every insider has at least one purchase worth $10,000 or more;
3. the sum of all the purchases of the qualified insiders in the window is
   at least $500,000.

The officer-or-breadth version also requires a qualifying officer or at least
four buyers and $1 million total, with qualifying purchases on two trade dates.

The window is inclusive and is computed backwards from the trade date that
triggered the evaluation:

```text
start = end_date - 5 calendar days
trade_date BETWEEN start AND end_date
```

Important details:

- an insider counts only once, even with multiple purchases;
- an insider below the minimum threshold does not enter the cluster, but does not
  block the others;
- once qualified, their total includes **all** the purchases in the window, even
  those below the threshold;
- the total shown is the sum of the qualified insiders, not the issuer total;
- the role shown is that of the most recent purchase;
- the accession shown is that of the most recent purchase.

### Example

Under the minimum-cluster-size ruleset:

| Insider | Purchases in the window | Qualified | Total |
|---|---|---|---|
| A, CEO | 300.000 | yes | 300.000 |
| B, director | 8.000 + 280.000 | yes, for the second | 288.000 |
| C, CFO | 320.000 | yes | 320.000 |

The cluster has 3 insiders and 908.000 USD total. Without C it would have 2
insiders and 588.000 USD, so it would meet the dollar threshold but would not
qualify as a cluster. If B had only 8.000, only A and C would count, and the
cluster would also fail to qualify.

Return evaluation covers saved signals and watchlist entries, including
qualifying single buys. The cluster's minimum insider count is applied only
when detecting a buying cluster.

### Why the total may not be enough

The total alone is not a signal: a single insider can buy 600.000 USD. The rule
requires different people, because the hypothesis is that several parties with
independent information reach the same conclusion in the same window.

## Single large purchase rule

Under the minimum-cluster-size ruleset, a single purchase is significant when
it is at least $1 million and satisfies at least one of these conditions:

- **first purchase in 12 months**: there is no previous purchase by the same
  insider on the same issuer, or the last one is older than 365 days;
- **stake jump**: the personal stake grows by at least 25%;
- **company top executive**: role or title contains CEO, chief executive, CFO,
  chief financial, president or chair.

The officer-or-breadth version requires the 25% stake increase for single buys.
A single buy does not require a qualifying cluster.

A large purchase by a director without a first time and without a stake jump is
not a signal. It is a conservative choice: without one of the three elements
there is no strong reason to distinguish it from a normal rebalancing.

## Dedupe and state

The correlation state has a key and an expiry:

| Type | Key |
|---|---|
| cluster | `cluster:cik:<issuer_cik>` or `cluster:name:<name>` |
| single | `single:cik:<issuer_cik>:<owner_key>` |

Behavior:

- a cluster with the same number of members is not republished;
- a cluster is republished when the number of members grows;
- after 10 days the state expires and the same cluster can go out
  again;
- a single purchase is not republished as long as the state is valid;
- the expiry is renewed on every publication.

This is a repeat-alert cooldown. After it expires, a new filing must still
qualify and pass deduplication. Existing signals, watchlist entries and their
evaluation results stay in the database.

## Deterministic event id

For a cluster:

```text
event_id = sha1(
  "cluster" | ticker | window_days | owner_cik_1 | ... | owner_cik_n
)[0..32]
```

The members are ordered and deduplicated. For a single:

```text
event_id = sha1("single" | ticker | owner_key | trade_date)[0..32]
```

The id does not depend on the total, the accession, the execution time or the
number of attempts. A restart or a retry cannot create a duplicate.

The reference correlator also included count, total, last accession and, for the
single, an hourly bucket. Here the formula is deliberately narrower, as required:
members, ticker and window. The consequence is that an increase in the total with
the same members does not generate a new id, while adding a member does. It is
the desired behavior for the channel.

## Score and priority

The 0 to 100 score measures the strength of the signal, it is not advice:

| Element | Points |
|---|---|
| base | 15 |
| total ≥ 200k, 500k, 1M | +10 per threshold |
| at least 2 insiders | +25, plus 5 for each insider beyond the second, up to +10 |
| company top executive | +15 |
| stake jump | +10 |
| first purchase in 12 months | +5 |
| stock decline in the last month | +10 |
| market cap below 2 billion and total ≥ 100k | +5 |

Priority: `HIGH` from 70, `MEDIUM` from 45, `LOW` below 45.

The one-month decline is computed by the price enrichment (`src/market/prices.ts`)
from Yahoo Finance: it compares the latest close with the close about 21 trading
sessions earlier. Without a price (`PRICE_ENRICH_ENABLED=false`, timeout or
missing ticker) the reason does not appear and the points are not awarded.

The market-cap bonus is implemented, but the public chart endpoint does not
expose `marketCap`, so in practice those 5 points are never awarded.

## Signal payload

Main fields:

- `event_id`, `generated_at`, `kind`, `source`;
- `ticker`, `issuer_cik`, `issuer_name`;
- `insider_count`, `total_value`, `window_days`;
- `members`, with name, role, value, date and accession;
- `reasons`, in English, for the channel;
- `score`, `priority`, `title`, `summary`;
- `explanation`, `news`, `similar`, added by the agent;
- `accession`, `sec_url`;
- `synthetic`, true only for the demo.

The status page and the API expose the same payload, plus `delivered` computed
from the deliveries table.

## SEC data limitations

- A Form 4 may arrive late or be amended with a `4/A`.
- A 10b5-1 plan may explain a scheduled purchase: the flag is stored, but it
  does not exclude the signal.
- The reported price may be rounded or refer to an average price.
- Tickers change, ADRs and multiple classes require attention.
- A purchase may be compensation or an exercise, not conviction.
- The SEC does not provide a closing price: the evaluation uses a separate public
  API.
- The SEC time zone is Washington, the window's is the declared trade date.

For this reason the message always includes the link to the SEC document and a
disclaimer.

## Tests

`test/cluster.test.ts` covers:

- cluster above and below the thresholds;
- insider below the minimum threshold;
- sum of multiple purchases by the same insider;
- stability of the `event_id` as the order and the time vary;
- independence of the id from the total;
- dedupe, expiry and new member;
- single purchase with role, first purchase, stake jump;
- absence of the three requirements;
- turning off the single rule;
- non-US purchases.

`test/form4.test.ts` covers purchase, sale, multiple reporting persons, option
grant, SGML document and malformed input. `test/config.test.ts` verifies the mock
default, the User-Agent validation and the derivation of the connector URLs.
`test/telegram.test.ts` covers HTML escaping, 4096-character split and dedupe of
the simulated delivery.
