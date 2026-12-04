# BTC 5-minute wick-reclaim paper bot

The active production entrypoint is `WickReclaimBot`, with a live paper dashboard at `/`. The bot does not place real orders.

## Active paper strategy

- Binance BTCUSDT live trades form the current 5-minute candle; three completed, contiguous Binance 5-minute candles provide recent trend and swing context.
- A lower wick plus live snapback can signal UP; an upper wick plus live drop can signal DOWN. The current candle can still be red or green; its color is displayed but is not a gate.
- With-bias setups use a smaller wick/reclaim threshold. Countertrend or range setups must sweep the prior three-candle swing and reclaim more of the wick. Stale, incomplete or misaligned data produces no signal.
- Either Polymarket outcome must have a fresh ask at or below **$0.30**. Each entry requests **100 shares**; fills depend on available cash, fee schedule, visible depth, and 500 ms post-trigger latency.
- A confirmed opposite wick signal starts an exit against visible bids. At most one reversal is allowed per five-minute window. Without an opposite signal, positions settle at the official market result.
- The active fee schedule is charged on buys and sales. There is no profit rollover, compounding, or martingale sizing.
- The previous rotating-box ledger is archived before the strategy switch; the new paper ledger starts at **$1,500** and persists its reset marker across restarts.

This is an experimental heuristic, not a forecast or evidence of profitability. Paper fills cannot reproduce queue position or market impact.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.
