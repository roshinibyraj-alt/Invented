# BTC 5-minute two-step price-recovery paper bot

The production entrypoint is the independent UP/DOWN recovery bot. The service is paper-only and never submits live orders.

## Active paper strategy

- The previous fully closed Binance BTCUSDT 5-minute candle gates the window: green allows UP only, red allows DOWN only; a doji inverts the immediately preceding candle, and two consecutive dojis block both sides.
- The first qualifying recovery trigger locks the window to that side. The opposite side cannot enter until the next 5-minute window.
- A side's $0.40, $0.30, and $0.20 dip levels each arm independently after the ask falls strictly below the level.
- Each armed dip level has two separate 200-share entries: a first trigger at or above $0.55, and an add-on at or above $0.70. If all three levels are armed, they can trigger together for 600 shares at each stage.
- The window allows up to six 200-share entries on the locked side. Each order is all-or-none, waits 500 ms for a fresh book, shares visible depth with other simultaneous paper fills, respects the $0.99 ask ceiling, and charges the venue fee schedule.
- Positions remain open until the official market resolution. The candle gate, one-side lock, $0.99 ceiling, and paper-only mode are unchanged.
- The old paper ledger is archived; the new ledger starts at **$5,000** with empty trade history, no positions, and a persistent reset marker. If a $1,500 ledger from the immediately preceding deployment is already active, the bot adds $3,500 once and preserves any trades or positions made since that deployment.

This is an experimental heuristic, not a forecast or evidence of profitability. Paper fills cannot reproduce queue position or market impact.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.
