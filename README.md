# BTC 5-minute timed-threshold paper bot

This is a paper-only strategy, not live trading.

- BTC five-minute UP/DOWN markets only. The trade selector uses the schedule and token asks; the probability model remains a passive research comparator and does not affect orders.
- Cheap phase: at 0, 15, 30, 45, 60, 75, and 90 seconds, lock the initially lower-ask side and attempt exactly 50 shares only if it remains cheaper and all fills are strictly below $0.40.
- Expensive phase: at 105, 120, 135, 150, 165, 180, and 195 seconds, attempt exactly 50 shares on that same side only if it is now more expensive and all fills are strictly above $0.50.
- No new buys during the 90–105 second gap or after 195 seconds. Each entry slot is attempted at most once; an invalid/stale book, failed price gate, unknown fee schedule, insufficient visible depth, or insufficient available cash skips that slot. Buys are not partially filled.
- No percentage cap per entry or on aggregate open cost. Available paper cash, valid fees, fresh books, and enough visible ask depth for all 50 shares remain hard safeguards. The entry schedule is experimental and is not evidence of profitability.
- Before window close, a fresh matching best bid at or above $0.99 triggers paper TP, credited at a **synthetic $1/share with no exit fee or depth requirement**, per the requested accounting rule. This is not an executable return. At or below $0.01 bid, SL triggers and remains latched; remaining shares sell against visible bids, net of fees. Stop fills may be partial or below $0.01. Bid liquidity is shared across positions and persisted so it is not reused on restart. TP/SL stays active after the entry cutoff and while entries are paused.
- At window close, no further TP/SL fills occur; any remaining shares await official resolution at $1/$0. There are no model exits. This bot polls books; it cannot detect a price touched only between polls.
- The top dashboard cards summarize remaining UP/DOWN shares and share-weighted average entry before fees. Live asks and bids are for the current market only; earlier-window shares awaiting results are separately identified.
- The passive model audit records eligible forecasts and confirms official outcomes with two consistent checks. Those samples are for research only and cannot block, trigger, or close a trade.

The five-minute paper account starts at $1,500. The user-authorized TP/SL upgrade changes the strategy ID to `invented-btc5m-timed-threshold-tpsl-v5`: on first startup the prior ledger is archived and active positions/history are reset. Reset metadata is persisted and exposed in state. Later restarts restore the new ledger, positions, history and schedule slots without another reset.

## Run

Node.js 22 or later, no Python model worker required:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to a file on persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup; no real order execution exists here.

Dashboard `/`; state `/api/state`; health `/api/healthz`. Missing executable marks are shown as unknown, not zero. Paper fills cannot reproduce real queueing, market impact, or guaranteed availability after latency.
