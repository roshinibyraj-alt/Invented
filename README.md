# BTC 5-minute opposite-side wick paper bot

The active production entrypoint is `WickReclaimBot`, with a live paper dashboard at `/`. The bot does not place real orders.

## Active paper strategy

- Binance BTCUSDT live trades form the current 5-minute candle; three completed, contiguous Binance 5-minute candles provide recent trend and swing context.
- A lower wick is measured from the lower body edge to the candle low; an upper wick is measured from the high to the upper body edge. A measured wick plus a live snapback can signal a side; the candle can be red or green and color is not a gate.
- With-bias setups use a smaller wick/reclaim threshold. Countertrend or range setups must sweep the prior three-candle swing and reclaim more of the wick. Stale, incomplete or misaligned data produces no signal.
- Capture the first confirmed wick signal for each five-minute window, then target the opposite Polymarket outcome. Keep that signal saved while waiting for the opposite side's fresh ask to be strictly below **$0.50**; it expires at the window close. Each entry requests **100 shares**; fills depend on available cash, fee schedule, visible depth, and 500 ms post-trigger latency.
- An opposite wick is informational only; it never sells or reverses an open position. Positions settle at the official market result.
- Open-position rows show entry price/time and the latest bid mark/time. Closed trades show entry price/time and the effective exit price/time.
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
