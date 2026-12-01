# Archived strategy: confirmed one-minute Williams fractals

This file describes an inactive historical strategy. The production entrypoint now
runs `RotatingBoxBot` (`invented-btc5m-rotating-boxes-v12`). See `README.md` for the
current price-capped UP/DOWN boxes, one-entry-per-window rule, profit rollover, and
one-time paper-ledger reset. The legacy fractal module is not loaded by `index.js`.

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
**Alignment is informational only and never vetoes an entry.** Missing, stale
or disagreeing live Chainlink data does not prevent a qualifying fractal trade.
The official opening reference remains displayed; official settlement is unchanged.
Binance WebSocket price must be connected, at most five seconds old, not in the
future, and must still hold the signalled level.

Chainlink recovery allows 60 seconds for new-connection bootstrap, independently
of old samples. After receiving current data, 20 seconds of silence reconnects.
Handshake timeout is 20 seconds; retries back off 2, 4, 8, 16, then 30 seconds.
Fresh data resets backoff. A provider outage is shown as stale, not as fresh data.

Entry diagnostics expose the current block code and recent rejected setups.
Counters count each signal once per reason, not each WebSocket update, persist
across restarts, and do not fabricate historical rejection reasons.

Target 50 shares. No model-generated win probability or positive-edge claim.
There is no maximum ask-price or spread gate. IOC execution waits >=500ms and requires an exchange book timestamp after that
deadline. First executable post-delay book either fills eligible visible depth
once or cancels; it cannot wait for a more favourable price. A missing post-delay
book times out after five seconds. Partial remainder is cancelled.
Target size remains 50 shares, limited by actual ask depth and available paper
cash; entry fees are still charged.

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

The subsequent optional-Chainlink gate revision keeps the existing reset marker,
ledger, cash, positions, orders and signal history. It does not trigger a reset.

The dashboard displays one-minute OHLC candles, confirmed high/low fractals with
confirmation times, technical setups and actual paper entry markers. BTCUSDT
chart prices and BTC/USD reference values are labelled separately.

Run `npm test` / `npm run build`. No live execution exists, and no profitable edge
has been established.
