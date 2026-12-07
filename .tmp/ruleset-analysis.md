# SEC Form 4 ruleset backtest vs SPY

Evaluation cutoff: **December 4, 2026**. All dates below are in 2026 unless noted. This is a gross, equal-weight **per-trade** comparison of deterministic rule signals; it does not estimate the return on a funded portfolio or test the agent’s decisions.

**Conclusion:** Minimum was the better of the two shipped configurations at the primary 40-session horizon. It led in training and finished **4.71 percentage points ahead of Officer/Breadth** in the chronological holdout, but it still **lagged SPY by 7.04 points across 173 trades**. None of the seven configurations beat SPY out of sample at any tested horizon. Minimum is the stronger 40-session baseline for a future comparison; the replay does not support choosing any of these strategies over SPY.

## What the engine implements

The registry in [`src/rules/registry.ts`](../src/rules/registry.ts) ships two versions. `2026-12-04-min-cluster-size` is the code default; `2026-12-06-officer-or-breadth` was the active version in the configured Postgres database during inspection. Neither was historically live over the whole test window. Both were replayed counterfactually.

| ID / label used here | Cluster entry test | Single entry test |
|---|---|---|
| `2026-12-04-min-cluster-size` (**Minimum**) | At least 3 distinct qualifying buyers and at least $500,000 total | Triggering purchase ≥$1M **and** a top leadership title, no previous `P` buy observed in the preceding 365 calendar days, or a personal stake jump ≥25% |
| `2026-12-06-officer-or-breadth` (**Officer/Breadth**) | Same minimums **and** at least one qualifying Form 4 officer, **or**, given those same minimums, ≥4 buyers, ≥$1M total and qualifying trades on ≥2 distinct trade dates | Triggering purchase ≥$1M **and** personal stake jump ≥25% |

Both use the settings vector `(clusterDays, minBuyCluster, clusterMinInsiders, minTotal, bigTrade, stakeJumpPct, dropPct, expireDays, singleBigEnabled) = (5, $10k, 3, $500k, $1M, 25%, 15%, 10, true)`. The ruleset classes close over their constants; legacy environment settings do not tune them. `singleBigEnabled` is true in both sets and is metadata, not a runtime branch in `evaluatePurchase`.

- **Cluster membership:** code `P`, same issuer CIK, trade date in the inclusive range `[trigger trade date − clusterDays, trigger trade date]`. A buyer needs ≥1 line at the $10k floor; the cluster total then sums *all* `P` purchases in the range for those buyers. Officer/breadth evidence uses only the lines at the floor. A buyer is identified by CIK, or by normalized name if missing. Direct/indirect duplicate reports are recognized by the engine’s explicit ownership-link and same-economics test.
- **Leadership / recency / sizing:** leadership is a case-insensitive substring match on role plus officer title (`ceo`, `chief executive`, `cfo`, `chief financial`, `president`, `chair`), distinct from the reported `isOfficer` flag. Recency uses the last earlier `P` trade by that owner at that issuer, with no dollar floor; a missing prior row counts as first in the engine. The stake jump uses the stored line-level rounded percent, or the engine’s fallback `100 × shares / (sharesAfter − shares)` rounded to one decimal, undefined when prior shares are nonpositive. This is not a measure of the buyer’s aggregate holdings.
- **Precedence and repeated signals:** cluster takes precedence when both tests pass. The 10-calendar-day state suppresses a single for the same owner and issuer and suppresses a cluster for the same issuer unless the count grows. The signal ID separately deduplicates by ticker/window/buyer set for clusters and ticker/owner/trade date for singles. The runner follows the immediate-publish state policy (`AGENT_ENABLED=false`), with separate state and IDs per variant.
- **Scoring:** big size, buyer count, leadership, observed first buy, stake jump, the one-month price drop, and optional small-cap enrichment contribute to score/priority in [`src/rules/cluster.ts`](../src/rules/cluster.ts). `change1m <= −15%` adds a reason and 10 points; it does not qualify an entry in either shipped version. The live price enricher normally compares 21 bars using a 45-calendar-day query. A market cap below $2B can add 5 points at ≥$100k total if provided; the source database has no historical market-cap observations. No score, news, learned reason weight, alert/watchlist status, or LLM filter is used here.

### Reproducible strategy vectors

For every entry configuration below, test three distinct vectors `(entry, H, exit)` with `H ∈ {20, 40, 60}` SPY sessions. Entry is long at the first SPY session close **strictly after** the trigger’s SEC filing date. Exit is the close exactly `H` SPY sessions after entry; no stop, target, signal reversal or early exit.

| Configuration | Entry component |
|---|---|
| Minimum | Unchanged engine decision under the Minimum class |
| Officer/Breadth | Unchanged engine decision under the Officer/Breadth class |
| Officer/Breadth 4d / 6d | Change only `clusterDays` to 4 or 6 calendar days, respectively |
| Officer/Breadth jump 20% / 30% | Change only `stakeJumpPct` to 20 or 30, respectively |
| Officer/Breadth + prior drop | Use the unchanged Officer/Breadth event stream, then require an adjusted-close drop of at least 15% over the 21 SPY sessions ending at the last completed session **before the filing date**; require all 22 matched closes. Unknown drop means no entry. Correlation state still follows every underlying Officer/Breadth engine hit, even if the overlay does not trade it. |

The four one-parameter variants use the real engine and registry copied to a temporary subdirectory of `.tmp/`; the script replaces one literal in a copied ruleset per variant and removes the copy after replay. The prior-drop gate is a backtest-only overlay.

## Evidence and protocol

- **Filings:** the configured database is Supabase Postgres (`outsiders_agent.purchases`), read in a repeatable-read, read-only transaction. The default local SQLite path has no production history; the preview/demo SQLite caches contain synthetic evaluations and were not used. The included snapshot uses the stored Form 4 `P` rows rather than re-downloading individual filings. [`src/edgar/form4.ts`](../src/edgar/form4.ts) retains non-derivative `P`/`S` lines and uses the first reported owner for joint filings; the actual store contains only `P` rows. Available fields include accession, filing **date**, trade date, ticker/name and issuer CIK, owner CIK/name, reported role/title and officer/director/10% flags, shares, trade price, value, acquisition/disposition, post-trade shares, rounded stake change, ownership type/nature/security, and a parser-derived Rule 10b5-1 flag. There is no SEC acceptance timestamp in the stored purchases, point-in-time security identifier mapping, issuer-wide shares outstanding, or verified pre-2026 purchase history. `created_at` is a database ingest timestamp, often long after the actual filing. The engine does not gate on the plan flag or acquisition/disposition field; the replay preserves that behavior.
- **Availability:** a filing is usable from its `filed` day, never its `tradeDate`. Each issuer history passed to `evaluatePurchase` contains only that day and earlier dates. Same-day filings are treated as a batch, then triggered deterministically in stored `filed, accession, trade_date, id` order; the batch assumption is feasible for a later session close. January warms up the 5-day window and deduplication state. It does **not** warm up 365 calendar days: a “first” may reflect left-censoring, particularly early in the year. The script counts singles that depend solely on that path. The parser/replay does not reconstruct amended filing corrections, original poll arrival order, or multi-owner attribution.
- **Prices:** there is no historical OHLC table. Stored `evals` contain the entry date/price and horizon returns for past published alerts/watchlist rows, with 140/136/130 Yahoo rows at 20/40/60 days; these are selected outcomes, insufficient for alternative-rule replay. This replay independently snapshots Yahoo chart USD adjusted closes for every candidate symbol and SPY. It uses the filing ticker with the project’s dot-to-hyphen convention; stock and SPY must have exact entry and exit closes on the same dates. Unknown ticker, unavailable Yahoo series and missing endpoint prices are counted, not replaced by zero or shifted to a nearby close. No unadjusted fallback is used. Ticker reuse, changed symbols, OTC coverage and delistings remain potential biases.
- **Trades:** start only after January. Within each configuration and horizon, choose the first eligible signal in replay order per issuer, and skip that issuer’s further entries until strictly after the scheduled exit close. A missing endpoint does not retroactively free the reserved period. Trades in different issuers may overlap. Separate holdings across horizons mean trade counts can differ for reasons other than maturity.
- **Returns:** `stock = stock_exit / stock_entry − 1`, `SPY = SPY_exit / SPY_entry − 1`, and `excess = stock − SPY`. Report arithmetic mean excess in percentage points and hit rate `count(excess > 0) / comparable trades`, plus the comparable trade count. Equal weighting is per trade, with no risk, costs, slippage, capacity, capital sizing or idle-cash adjustment. The project evaluator in [`src/eval/returns.ts`](../src/eval/returns.ts) uses the first close **on or after** the filing date; the script repeats that convention as a sensitivity check, since on-market-day filings could be published after that close.
- **Split and selection:** train on February 1–June 30 filings whose exits are strictly before July 1; purge training entries whose exits reach July 1 or later. Test on July 1–December 4 filings with completed exits by December 4; unfinished trades do not count. Rank only the two shipped configurations by training mean excess at **40 sessions**, requiring ≥30 comparable training trades; take that choice into the test period. The other horizons, the four adjacent thresholds, and the drop overlay are diagnostics, not alternate ways to choose a winner. The split is a retrospective holdout, with no claim that the rule authors were blind to 2026 filings or outcomes.

## Results

**Sample and coverage.** The snapshot contains **20,042** purchase lines, of which **19,919** were usable (12,307 accessions, 2,652 issuers, 232 filing dates, January 2–December 4). It excludes 122 rows with invalid dates and one trade dated after its filing. Among usable rows, 1,513 have a null stored stake change, 889 lack a usable mapped ticker, and 57 have an SEC `P` transaction code with disposition `D`; this replay keeps those 57 because the engine keys on `P`. The download log contains 166,501 outcomes and nine recorded errors; those rows are per job/day/accession and do not establish complete market coverage. After warmup, Minimum emitted **967** rule events (320 clusters, 647 singles); Officer/Breadth emitted **552** (271 clusters, 281 singles).

The Yahoo snapshot covers 609 requested symbols, including SPY: 591 returned USD adjusted prices, nine returned HTTP 404, eight had no bars, and one was non-USD. The SPY calendar has 233 sessions; last mature entry dates were November 5, October 8 and September 10 for 20, 40 and 60 sessions, respectively. As a price/calendar cross-check, using the **stored evaluation entry dates** reproduced the SPY return on all 406 stored real 20/40/60-day rows and the stock return on all 328 rows with matching closes in the snapshot, within **0.00008 pp**. Those rows did not enter the rule comparison.

`n` is comparable trades; mean excess is in percentage points and hit rate is the share beating SPY. Rows across configurations and horizons reuse trades and cannot be added together.

| Configuration | Sessions | Train n | Train excess | Train hit | Test n | Test excess | Test hit |
|---|---:|---:|---:|---:|---:|---:|---:|
| Minimum | 20 | 282 | −0.83 | 42.6% | 220 | −3.18 | 36.4% |
| **Minimum** | **40** | **190** | **−6.20** | **32.1%** | **173** | **−7.04** | **30.6%** |
| Minimum | 60 | 160 | −9.91 | 25.6% | 124 | −11.58 | 25.0% |
| Officer/Breadth | 20 | 163 | +0.19 | 40.5% | 111 | −3.12 | 38.7% |
| **Officer/Breadth** | **40** | **108** | **−8.77** | **25.9%** | **88** | **−11.75** | **25.0%** |
| Officer/Breadth | 60 | 90 | −12.75 | 22.2% | 64 | −14.91 | 25.0% |
| Officer/Breadth 4d | 20 | 160 | +0.27 | 40.6% | 109 | −3.16 | 38.5% |
| Officer/Breadth 4d | 40 | 106 | −8.92 | 25.5% | 86 | −12.31 | 23.3% |
| Officer/Breadth 4d | 60 | 88 | −12.72 | 21.6% | 64 | −14.91 | 25.0% |
| Officer/Breadth 6d | 20 | 167 | +0.31 | 41.3% | 113 | −2.97 | 39.8% |
| Officer/Breadth 6d | 40 | 109 | −8.67 | 25.7% | 90 | −11.40 | 26.7% |
| Officer/Breadth 6d | 60 | 91 | −12.80 | 22.0% | 65 | −14.66 | 24.6% |
| Officer/Breadth jump 20% | 20 | 171 | +0.26 | 41.5% | 118 | −2.98 | 39.0% |
| Officer/Breadth jump 20% | 40 | 113 | −8.16 | 27.4% | 95 | −10.69 | 28.4% |
| Officer/Breadth jump 20% | 60 | 95 | −11.13 | 24.2% | 68 | −14.57 | 25.0% |
| Officer/Breadth jump 30% | 20 | 155 | +0.51 | 41.9% | 107 | −3.17 | 38.3% |
| Officer/Breadth jump 30% | 40 | 101 | −8.18 | 26.7% | 86 | −11.70 | 25.6% |
| Officer/Breadth jump 30% | 60 | 85 | −12.26 | 22.4% | 63 | −14.85 | 25.4% |
| Officer/Breadth + prior drop | 20 | 58 | −0.77 | 37.9% | 26 | −13.72 | 23.1% |
| Officer/Breadth + prior drop | 40 | 42 | −9.04 | 21.4% | 23 | −20.61 | 21.7% |
| Officer/Breadth + prior drop | 60 | 35 | −11.51 | 25.7% | 18 | −20.34 | 33.3% |

**Primary holdout (40 sessions).** Minimum averaged −7.34% stock return against −0.30% SPY; Officer/Breadth averaged −11.96% against −0.21% SPY. The two shared 86 issuer/entry-date pairs, which averaged −11.75 pp; Minimum’s 87 exclusive pairs lost −2.38 pp, and Officer/Breadth’s two exclusive pairs lost −11.59 pp. Minimum’s 45 first-buy-only singles averaged −4.73 pp; its 80 other singles averaged −6.45 pp and its 48 clusters averaged −10.19 pp. These are descriptive slices of executed trades; dropping a branch could change which later trades enter.

| 40-session accounting | Minimum train | Minimum test | Officer/Breadth train | Officer/Breadth test |
|---|---:|---:|---:|---:|
| Rule events before trade filters | 518 | 449 | 305 | 247 |
| Purged at July split | 219 | — | 140 | — |
| Immature at cutoff | — | 183 | — | 112 |
| Same-issuer overlap | 63 | 55 | 36 | 28 |
| Invalid ticker or unavailable price | 46 | 38 | 21 | 19 |
| Comparable trades | 190 | 173 | 108 | 88 |

The 40-session test had 211 and 107 scheduled trades, respectively, after maturity and overlap checks; returns were observed for 82.0% and 82.2%. Missing returns would have to average about **+32 pp** for Minimum or **+54 pp** for Officer/Breadth just to bring the respective holdout mean to zero. This arithmetic is a sensitivity check; the missing cases may be systematically different. For the drop overlay, 138 of 552 Officer/Breadth events lacked the required prior closes; 145 passed the drop threshold and 23 were comparable at 40 sessions in the holdout.

## Overfitting and statistical power

- **Multiple comparisons:** seven configurations × three horizons means 21 related cells in each period, before the six filing-day timing checks and other exploratory slices. The four local parameter changes did not rescue the stricter rule: its test mean was −11.75 pp at 40 sessions, versus −12.31/−11.40 pp at 4/6 days and −10.69/−11.70 pp at 20%/30% stake thresholds. The largest positive training cell (+0.51 pp, jump 30% at 20 sessions) reversed to −3.17 pp in the holdout. No significance claims are made from searching across cells. The apparent advantage of shorter holds is also confounded by different trade sets and maturity dates.
- **Entry timing and outliers:** the project’s on-or-after-filing-close convention eased the 40-session test losses to −4.51 pp (Minimum, n=172) and −8.34 pp (Officer/Breadth, n=87); the ranking and failure to beat SPY held. Under the primary entry convention, winsorizing excess returns at the 5th and 95th percentiles gave −7.66/−11.33 pp; dropping one issuer at a time gave ranges of −7.96 to −6.52 pp and −12.70 to −10.79 pp, respectively.
- **Time dependence:** at the primary horizon the holdout spans only **69 possible entry sessions**, with overlapping 40-session returns despite having 172 and 87 distinct issuers. The runner jointly resamples entry-time blocks across both strategies (4,000 draws, fixed seed). The 40-session block resampling gave descriptive 95% percentile ranges of **−10.92 to −6.51 pp** for Minimum vs SPY and **+3.34 to +5.14 pp** for Minimum minus Officer/Breadth. Shorter 20-session blocks gave **−12.45 to −2.49 pp** and **+3.27 to +6.09 pp**. One short market window contains fewer than two full 40-session blocks; those ranges describe the observed window and should not be interpreted as calibrated confidence intervals for future returns. Minimum led in the July, August and September filing cohorts and trailed in the small mature October cohort (7 vs 5 trades).
- **What isn’t proven:** With a small number of trades, outperforming SPY is not evidence of a durable edge. Even hundreds of overlapping positions over part of one year give little independent information about how a strategy behaves across regimes. A single positive cell or a good month cannot establish alpha, and this holdout does not prove that the Minimum ruleset is optimal, that its first-buy branch is predictive, or that either configuration will keep underperforming. No portfolio return, risk-adjusted alpha or live execution edge was measured. A credible confirmation would keep the configuration, horizon and execution rule fixed and use untouched periods across multiple years, including a prior year of filings for the recency test and delisting-aware prices.

## Reproduction

From `/workspace/outsiders-agent`, use Node 24 with the repo dependencies installed:

```sh
# Exact rerun from the frozen inputs; no network or credentials.
node .tmp/ruleset-backtest.ts

# Optional refresh from configured Postgres (read-only) and Yahoo.
# Historical rows, ticker coverage and adjusted price history can change.
node --env-file-if-exists=.env .tmp/ruleset-backtest.ts --snapshot-filings --snapshot-prices
```

The runner writes `.tmp/ruleset-results.json`, including the snapshots’ SHA-256 digests, split-level exclusion counts, the comparison and diagnostic summaries. Its inputs are `.tmp/ruleset-filings.json.gz` and `.tmp/ruleset-prices.json.gz`, which are local snapshots and not included in Git. The application sources are at revision `71e7fb979297d5cf9e2949cf012a81ee4eecedeb`; no application code, active ruleset, or database contents were changed.
