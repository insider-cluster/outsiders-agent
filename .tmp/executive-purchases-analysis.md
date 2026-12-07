# Discretionary CEO/CFO purchases vs SPY

**The new ruleset did not pass.** It beat matched SPY by **0.42 percentage points before costs** across 669 trades. After the specified 0.50-point round-trip cost, it lagged SPY by **0.08 points**. It underperformed in 2024 and outperformed in 2025. The rule remains a research prototype.

## Candidate and independent test

This is a new single-purchase ruleset prototype based on a narrower Form 4 signal: a reported CEO or CFO acquiring at least $100,000 in directly held common equity, without a reported Rule 10b5-1 plan, and disclosing the trade within four calendar days. It has no cluster, first-buy, or stake-jump gate. The exact predicate is in [`executive-purchases.ts`](executive-purchases.ts). A Form 4 `P` code does not distinguish all privately negotiated transactions, so “discretionary” denotes the observable screening conditions.

The [fixed protocol](executive-purchases-protocol.md) was written before examining this ruleset’s outcomes. The earlier 2026 sample informed the design and is not independent validation. The replication uses a different dataset: public [SEC quarterly insider transaction files](https://www.sec.gov/data-research/sec-markets-data/insider-transactions-data-sets) for 2024 and 2025, plus 2023 history to warm up the code-default baseline. This is independent historical replication, not a forward test. The test has one ruleset and one 40-session horizon; no threshold was selected from the replication results.

## Method

- Join the SEC quarterly submission, non-derivative transaction, reporting-owner and footnote tables. Keep Form 4/4-A code-`P` lines filed through 2025. Exclude joint filings from both strategies because the quarterly ownership table does not supply a reliable order for identifying the first reporting owner. Use the original trade date, filing date, ownership data and reported role, without future filings in the engine history. Amendments remain as reported; this does not reconstruct historical revisions. Detect plans from the reported flag, remarks, or retained footnote text.
- The normalized input contains 59,817 purchase lines, including 23,591 warm-up lines. The test years contribute 36,226 lines from 21,758 filings and 3,292 issuers. Eight candidate lines spot-checked against the original Form 4 XML all still qualified; three had different purchase values because the bulk tables rounded per-share prices. Across the test years, 46 otherwise-eligible lines were close enough to the $100,000 cutoff for half a cent of per-share rounding to matter. The replay uses the archived values as received.
- Run both classes through a temporary copy of the real correlation engine. The copy passes the triggering purchase into the single-trade predicate so the new rule can use fields the live engine’s existing predicate input omits. It also indexes direct-ownership reports by trade date before mirror matching; the existing mirror predicate already requires equal trade dates. The copy reproduced all 1,026 default-engine events exactly on the separate 2026 input, including its January warm-up. Both historical strategies use the same date-only replay, deduplication and same-issuer position constraints.
- Enter long at the first SPY session close after filing; exit at the close exactly 40 SPY sessions later. Require USD Yahoo adjusted closes for both stock and SPY on both dates; the stock ticker is taken from the filing and does not have a point-in-time identifier crosswalk. Missing data, including possible delistings, are excluded from the return denominator and tabulated. No ticker or missing endpoint is replaced by a nearby close.
- Mean excess is stock return minus SPY return over the matched dates. Net excess charges a 50-basis-point round trip to the stock. Trades are equally weighted and can overlap across issuers; the metric is neither a capital-weighted strategy return nor risk-adjusted alpha. To pass the fixed replication hurdle, the candidate needs positive pooled net excess and positive gross excess in each calendar year. The runner resamples shared 40-session blocks of entry dates to describe uncertainty without treating same-period stock returns as independent.

## Results

All figures are means across comparable 40-session trades. Hit rate is the fraction that beat SPY before costs.

| Ruleset | Filing cohort | Trades | Stock | Matched SPY | Gross excess | Net excess | Gross hit rate |
|---|---|---:|---:|---:|---:|---:|---:|
| Discretionary CEO/CFO | 2024 | 272 | +2.07% | +3.55% | −1.47 pp | −1.97 pp | 41.2% |
| Discretionary CEO/CFO | 2025 | 397 | +4.80% | +3.09% | +1.71 pp | +1.21 pp | 48.4% |
| **Discretionary CEO/CFO** | **Pooled** | **669** | **+3.69%** | **+3.27%** | **+0.42 pp** | **−0.08 pp** | **45.4%** |
| Minimum Cluster Size (default) | 2024 | 325 | +3.97% | +3.74% | +0.23 pp | −0.27 pp | 42.5% |
| Minimum Cluster Size (default) | 2025 | 415 | +1.07% | +2.77% | −1.70 pp | −2.20 pp | 41.0% |
| **Minimum Cluster Size (default)** | **Pooled** | **740** | **+2.35%** | **+3.20%** | **−0.85 pp** | **−1.35 pp** | **41.6%** |

- **Coverage:** the new rule emitted 876 signals. After excluding 103 overlapping same-issuer entries, 669 of 773 scheduled trades (86.5%) had comparable closes. The default emitted 1,250 signals, skipped 277 overlaps, and had comparable closes for 740 of 973 scheduled trades (76.1%). The missing returns are not necessarily random; the cohorts also differ by ticker and date.
- **Uncertainty and sensitivity:** the new rule’s gross advantage over the default was 1.27 pp. In 4,000 paired 40-session block resamples, the descriptive 95% percentile ranges were **−2.53 to +3.04 pp** vs SPY and **−1.68 to +4.16 pp** vs the default. Median gross excess was −1.54 pp. Capping returns at their 5th and 95th percentiles moved mean gross excess to −0.59 pp. A typical trade did not outperform, and the small positive gross mean was sensitive to tail returns.
- **Decision:** do not promote the prototype based on this test. It improved on the default in the pooled sample, but failed both prespecified criteria: positive pooled net excess and positive gross excess in each year. The result does not establish durable outperformance, and the app and active ruleset were left unchanged.

## Reproduction

From the repository root, with Node 24.2 or newer and project dependencies installed:

```sh
# Reproduce from the frozen, normalized filing and price snapshots.
node .tmp/executive-purchases-backtest.ts

# Re-normalize the saved SEC archives and refresh Yahoo prices.
node .tmp/executive-purchases-backtest.ts --normalize-filings --snapshot-prices

# To refresh the raw quarterly archives too, use a configured SEC contact.
# Requires unzip for archive parsing.
node --env-file-if-exists=.env .tmp/executive-purchases-backtest.ts \
  --download-sec --normalize-filings --snapshot-prices
```

Machine-readable results and SHA-256 digests are in [`executive-purchases-results.json`](executive-purchases-results.json). The frozen filing and price snapshots are local files under `.tmp/`; they are not included in Git. From a fresh checkout, use the download command above to rebuild the inputs. Evaluation uses the same replay and price helpers as the [original ruleset study](ruleset-analysis.md), with application engine revision `73e922a4e6f35dda8fd3f002fa532078ba0f7442`.
