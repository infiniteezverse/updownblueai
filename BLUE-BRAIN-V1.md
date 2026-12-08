# Blue Brain, Phase 1 (`blue-brain-v1.0-phase1`)

Phase 1 makes Blue AI a set of models whose influence depends on the market regime, and publishes what they say. It learns nothing yet. Learning comes in Phase 2, after this version has a track record.

Source: *The Blue Brain*, Research Edition 01 (chapters 44–54, Appendix G). Research labels below follow the book: **established** (methods with a long track record), **hypothesis** (our design choice, to be tested), **open** (not known yet).

## What runs each decision

For every open market, on every trade pass (at most once per 50 minutes):

1. **Regime (REG-1, hypothesis, fixed rule).** Two binary features, both computed from data up to now:
   - *volatile* if realised hourly vol is at least 1.25× its long-run level (`NAIVE_DAILY_VOL`), else *calm*;
   - *trend* if |trailing 24h return| is at least 1 daily sigma, else *chop*.
   - Four labels: `calm-chop`, `calm-trend`, `volatile-chop`, `volatile-trend`.
   - The rules are fixed before the forecast and not changed afterwards (book, ch. 44).
2. **Modules.** Each gives a probability of YES:

   | ID | Module | Source | Status |
   |---|---|---|---|
   | VOL-1 | Volatility-clustered forecast | existing `vol-cluster-v0.2` | established (GARCH-style clustering) |
   | MOM-1 | Trailing 24h momentum, continued to the horizon | `ret24` from CoinGecko hourly data | hypothesis |
   | CRD-1 | The crowd's price | on-chain market price | established as a signal; weight is a hypothesis |

   The naive long-run-volatility probability (`Base`) is not pooled. It is the anchor for shrinkage.
3. **Weights (prior table, hypothesis).** Each module's weight per regime comes from a fixed table in `keeper/brain.js`. The book calls these "theory" weights: why a module should matter in a given regime. In Phase 1 the reliability factor (the book's ρ, learned from out-of-sample record) is **fixed at 1**. Weights are renormalised per regime.
4. **Pooling (established).** Weighted logit pool: `logit p̄ = Σ wⱼ · logit pⱼ`, probabilities clipped to [0.03, 0.97] so no module can claim certainty.
5. **Disagreement and shrinkage (established as a technique; constants are hypotheses).**
   - `D = sqrt(Σ wⱼ (pⱼ − p̄)²)`, normalised by 0.15 (15 points of spread counts as full disagreement).
   - Published forecast = `base + (1 − 0.5 · Dₙ)(p̄ − base)`: at full disagreement the forecast keeps half its distance from the base rate.
   - Trade budget is multiplied by `1 − 0.5 · Dₙ`. High disagreement means smaller trades (book, ch. 46).
6. **Trader.** The published forecast replaces the single model's output in the existing trader (`belief`, `sway`, dead-band, caps). Those rules are unchanged.

## What gets published (decision made by the project owner)

Published with every decision, in `docs/ai-log.json` under each market's `brainLog`:

- the Brain version,
- the regime and its two features,
- every module's probability,
- the weights,
- the base rate, pooled probability, disagreement and its level,
- the published forecast and budget multiplier,
- a templated note stating these facts.

Not published: fitted parameters. Phase 1 fits nothing. Phase 2 fitted values (reliability factors, shrinkage strength κ) will stay private until there is enough track record, as agreed. The design constants above are published because they are design choices, not fitted results.

## Pre-registered test (decided now, before any Phase 1 results)

Phase 1 is kept only if, over at least **60 resolved markets**, the Brain's published forecast has a lower mean Brier score than VOL-1 alone, with an improvement of at least **0.005**, measured on the same markets at lock time. If not, the Brain reverts to VOL-1 and this doc records the result. The threshold may not be changed after the results are in.

The same comparison runs against the crowd (CRD-1) and against the base rate, and all three are published.

## Communication (templated, no new service)

- The note in each decision states regime, leading models, base rate, disagreement level and published probability. It uses only logged facts.
- An LLM-written voice would be a new external service. It would also receive state derived from this data, and the book says secrets must never reach that layer. It is **not** in Phase 1 and needs a separate decision.

## Not in Phase 1 (deliberately)

- Learned weights, reliability factors, shrinkage strength (Phase 2, walk-forward only, purged, per book ch. 48).
- Liquidation, funding, order-book and whale modules (Phase 3: new data feeds, which need approval).
- Triple-barrier labels and the trade-or-don't-trade meta-gate (book ch. 51). Phase 1 still uses the existing dead-band.
- Separate weights per horizon (book ch. 49).

## Guardrails from the book

- **No lookahead.** Every regime feature and module input is computed from data before the decision. The 24h return uses only past hourly prices.
- **Keep baselines.** Every snapshot carries the base rate and the crowd, so the comparison is always possible.
- **Disagreement is reported, not hidden.** The trade budget shrinks with it, and the note says which models conflict.

## Files

- `keeper/brain.js`: the Brain (pure functions, no network).
- `keeper/brain.test.js`: unit tests (`node --test keeper/brain.test.js`).
- `keeper/forecast.js`: adds `ret24` to the context, and an optional hourly drift override for MOM-1.
- `keeper/run.js`: calls the Brain on each trade pass, stores the snapshot, scales the budget.

## Open items

- UI: the market card and Blue AI tab do not show the Brain yet. Next step: a "why" strip per market (regime, modules, disagreement) and a regime-change line in the activity feed.
- Reading the remaining book chapters (learning toolkit ch. 50, breadth ch. 49 governance) before Phase 2.
- Lawyer review is still required before any move to real money. This doc does not change that.
