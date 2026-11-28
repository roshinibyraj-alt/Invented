# BTC 5-minute directional selector

The candidate is a regularized logistic classifier with a held-out Platt calibration layer. It estimates the chance that the current BTC 5-minute window settles UP; DOWN is the complement. Features are the BTC price gap to the market's reference price, time remaining, recent returns, and short-term realized volatility.

## Safety boundary

The candidate is **shadow-only**. It can display a fee-adjusted UP/DOWN choice, but it does not open or exit positions. The existing paper strategy remains the only strategy allowed to trade. The candidate is loaded from `models/directional-candidate.json` when that file exists; `DIRECTIONAL_MODEL_PATH` can override it. If the model is absent, the bot can still collect aligned feature snapshots when paper-ledger persistence is configured.

The live collector writes to `DIRECTIONAL_DATASET_PATH`, or to `directional-samples.jsonl` beside `PAPER_LEDGER_PATH` by default. It samples at minutes 1–4 of each window to match the backfill cadence. Outcomes are appended only after the market resolves.

## Historical evaluation

The checked-in candidate was trained and calibrated from resolved BTC 5-minute markets and one-minute Binance BTCUSDT candles. A chronological walk-forward evaluation covered the latest 30-day backfill available when it was generated:

- 8,615 resolved market windows and 34,460 aligned snapshots; 25 requested windows were unavailable.
- 25 sequential test folds; 7,200 unseen market windows and 28,800 snapshots scored in aggregate.
- Candidate: Brier score **0.1552**, log loss **0.4858**, directional accuracy **77.9%**.
- 50/50 baseline: Brier score **0.2500**, log loss **0.6931**, accuracy **48.3%**.
- Simple spot-above/below-reference sign baseline: accuracy **60.0%**.

These are directional forecast metrics, not trading returns. The historical endpoints do not provide past Polymarket executable bid/ask depth, so the backtest cannot establish entry fills, fees, exits, or net P&L. The sign baseline is not the existing bot's probability model.

## Reproduce and retrain

```sh
npm run backfill:directional -- --days 30 --out /tmp/directional-history.jsonl
npm run backtest:directional -- --in /tmp/directional-history.jsonl --model-out models/directional-candidate.json
npm test
```

The backfill uses resolved market outcomes from Polymarket Gamma and one-minute Binance closes. The backtest keeps every snapshot from a market window in the same chronological split. Do not interpret an improved directional score as evidence of a profitable strategy or enable execution based on these metrics alone.
