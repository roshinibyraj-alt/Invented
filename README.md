# BTC 5-minute rotating-box paper bot

**Active production entrypoint:** `RotatingBoxBot`, with a mobile-first dashboard at `/`.
The app is paper-only; it does not send live orders.

## Active strategy

- BTC five-minute UP/DOWN markets. UP qualifies when its fresh best ask is **$0.70 or lower**; DOWN qualifies when its fresh best ask is **$0.30 or lower**. These are hard limit prices; the simulated order never fills above its box price.
- At most one box may enter in each five-minute window. If both qualify on the same book update, the engine selects the larger relative discount; an exact tie is skipped.
- Each order has a 100-share base. Positive **net realized P&L after entry fees** from an officially resolved win is added as order value to the opposite box's next eligible order. That transferred value buys additional shares after the base; any unspent amount stays queued. Losses do not transfer.
- Boxes alternate after a filled entry. The next box waits for the prior position's official result, then waits for its own price cap if needed; it does not silently let the same side trade again.
- Entry uses a fresh visible ask book after 500 ms, with the current market fee schedule and available paper cash. Visible depth may produce a partial fill, which is recorded at its actual size and price.
- Positions are held through the window and paid only after official market resolution. The previous fractal selector, synthetic take-profit and stop-loss are inactive.
- The one-time strategy switch archives the previous active paper ledger, then starts a new $1,500 ledger. Its reset request ID is persisted so later restarts restore this new ledger rather than resetting it again.

The sizing/transfer loop is experimental and not evidence of profitability. Paper fills do not reproduce real queue position, market impact, or guaranteed liquidity after latency. See the dashboard for live quotes, box budgets, positions, transfer history, and realized results.

## Run

Node.js 22 or later, no Python model worker required:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to a file on persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup; no real order execution exists here.

Dashboard `/`; state `/api/state`; health `/api/healthz`. Missing executable marks are shown as unknown, not zero.
