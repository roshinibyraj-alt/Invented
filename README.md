# BTC 5-minute time-and-value paper bot

This is a paper-only strategy, not live trading.

- BTC 5-minute UP/DOWN markets only. A statistical ensemble estimates settlement probability from BTC movement and Chainlink/Binance history; its probabilities are experimental and uncalibrated.
- Compare both sides on conservative estimated probability versus executable ask, including fees and an uncertainty margin. No trade is forced.
- Target up to 50 shares per entry, limited to 2% of settled capital per entry and 5% total open cost.
- Allow up to 20 entries per market window, with a 5-second cooldown after a completed exit and no new entries in the final 20 seconds.
- New entries are enabled in PAPER mode. The bot only enters when its edge and fresh-book checks pass; it does not force a trade.
- While paused, record one fresh model forecast per eligible five-minute window, 60–120 seconds before expiry, with both market quotes and the official result. A result must be confirmed by two consistent closed-market checks before scoring. `/api/state` reports recent samples, resolution status, calibration, and Brier score; forecasts persist with the paper ledger.
- Wait at least 500 ms and use a later fresh book for simulated fills; actual ask/bid depth and taker fees apply.
- Model exits are paused while the held token's fresh best bid is above $0.80. At or below $0.80, strategy exits may sell only shares whose proceeds, net of exit fees, exceed their pro-rata entry cost including entry fees. Otherwise, hold to official settlement.
- At official settlement, winning shares pay $1 and losing shares pay $0. Holding a losing position to settlement can still realize a loss.

The five-minute paper account starts at $1,500. Changing strategy IDs archives the previous ledger and starts a fresh history once. Subsequent restarts restore this strategy's saved positions and history.

## Run

Node.js 22 or later, no Python model worker required:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to a file on persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup; no real order execution exists here.

Dashboard `/`; state `/api/state`; health `/api/healthz`. Missing executable marks are shown as unknown, not zero. Paper fills cannot reproduce real queueing, market impact, or guaranteed availability after latency.
