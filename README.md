# BTC 5-minute timed-threshold paper bot

This is a paper-only strategy, not live trading.

- BTC five-minute UP/DOWN markets only. The trade selector uses the schedule and token asks; the probability model remains a passive research comparator and does not affect orders.
- Cheap phase: at 0, 15, 30, 45, 60, 75, and 90 seconds, lock the initially lower-ask side and attempt exactly 50 shares only if it remains cheaper and all fills are strictly below $0.40.
- Expensive phase: at 105, 120, 135, 150, 165, 180, and 195 seconds, attempt exactly 50 shares on that same side only if it is now more expensive and all fills are strictly above $0.50.
- No trades during the 90–105 second gap or after 195 seconds. Each slot is attempted at most once; an invalid/stale book, failed price gate, unknown fee schedule, insufficient visible depth, or insufficient available cash skips that slot. Orders are not partially filled.
- No percentage cap per entry or on aggregate open cost. Available paper cash, valid fees, fresh books, and enough visible ask depth for all 50 shares remain hard safeguards. The entry schedule is experimental and is not evidence of profitability.
- Every position is held to official market settlement. No model exits, stop losses, or take-profit sales are used. At official settlement, winning shares pay $1 and losing shares pay $0; a losing position can still realize a loss.
- The passive model audit records eligible forecasts and confirms official outcomes with two consistent checks. Those samples are for research only and cannot block, trigger, or close a trade.

The five-minute paper account starts at $1,500. The existing `invented-btc5m-profit-only-v3` ledger is migrated to the timed strategy ID without resetting paper history. Later restarts restore saved positions, history, and already-processed schedule slots.

## Run

Node.js 22 or later, no Python model worker required:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to a file on persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup; no real order execution exists here.

Dashboard `/`; state `/api/state`; health `/api/healthz`. Missing executable marks are shown as unknown, not zero. Paper fills cannot reproduce real queueing, market impact, or guaranteed availability after latency.
