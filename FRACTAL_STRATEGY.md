# Active strategy: confirmed one-minute Williams fractals

The production entrypoint runs `FractalBot` (`invented-btc5m-fractal1m-v11`).
Old modules remain for historical compatibility and regression tests only. Their
dual-box placement, adaptive sizing, pauses and scheduled-entry logic do not run.

## Signals

- Continuous Binance BTCUSDT one-minute candles, REST warmup plus live kline WS.
- Strict five-bar fractals: two bars left, two CLOSED bars right. Marker time and
  confirmation time are distinct. No entries using levels first confirmed by
  the trigger candle. Missing candles block signal evaluation.
- ATR14, EMA9/EMA21. Absolute EMA separation > 0.15 ATR selects the trending
  regime. Trend-direction breakout or retest within three bars; otherwise range
  failed-breakout reversal. Retest takes priority; conflicting directions skip.
- Buffer max($2, 0.10 ATR14); confirmed levels expire after 15 minutes.
- Signal maximum age 20 seconds, no earlier than the current window start.
- Entry window: 30–195 seconds. At most one request, including cancellation and
  partial IOC fills, per five-minute window.

## Reference and execution

The official opening reference is fetched for the matching Polymarket window,
and its market rules must specify Chainlink TWAP60.
Current alignment uses a **derived** trailing 60-second average of timestamped
Chainlink observations (carry-forward at most three seconds). It is not a
verified official current TWAP. No missing long gaps are filled or fabricated.
The derived value must be above/below the official opening reference by the
signal buffer. Binance live price must still hold the signalled level.

Target 50 shares. No model-generated win probability or positive-edge claim.
Spread <= $0.03; every fill's price plus known per-share entry fee <= $0.65.
IOC execution waits >=500ms and requires an exchange book timestamp after that
deadline. First executable post-delay book either fills eligible visible depth
once or cancels; it cannot wait for a more favourable price. A missing post-delay
book times out after five seconds. Partial remainder is cancelled.

## Exits and history

Existing exit accounting is retained: fresh bid >=0.99 is credited at synthetic
$1/share (not an executable sale). Bid <=0.01 starts selling actual available
bid depth, without extra exit fee debits, and remains latched. Unclosed shares
wait for official resolution; there are no model or fractal reversal exits.

The user subsequently requested a fresh ledger. This release backs up the full
prior ledger and performs a one-time reset to $1,500, no positions, no orders and
no trade history. The request marker is persisted. Future restarts restore the
fresh history instead of resetting it again. The reset window is entry-locked
to avoid a second entry after erasing the earlier trade history.
Restarts cancel unfilled intents without making another entry possible in the
same window.

The dashboard displays one-minute OHLC candles, confirmed high/low fractals with
confirmation times, technical setups and actual paper entry markers. BTCUSDT
chart prices and BTC/USD reference values are labelled separately.

Run `npm test` / `npm run build`. No live execution exists, and no profitable edge
has been established.
