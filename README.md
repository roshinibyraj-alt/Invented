# BTC 5-minute Williams-fractal paper bot

**Current production entrypoint:** `FractalBot`, with a live one-minute candle
and confirmed-fractal dashboard. See [FRACTAL_STRATEGY.md](FRACTAL_STRATEGY.md)
for exact rules, data sources, cost guards and the requested one-time paper reset.
The older strategy notes below are historical and do not describe active entries.

## Historical strategy notes (inactive)

This is a paper-only strategy, not live trading.

- BTC five-minute UP/DOWN markets only. The trade selector uses the schedule and token asks; the probability model remains a passive research comparator and does not affect orders.
- Cheap phase: at 0, 15, 30, 45, 60, 75, and 90 seconds, independently choose the currently lower-ask side and attempt exactly 50 shares with every fill strictly below $0.50. The selected side can change at each slot.
- Later cheap slots: at 105, 120, 135, 150, 165, 180, and 195 seconds, again independently choose the currently lower-ask side and attempt exactly 50 shares with every fill strictly below $0.50. All 14 slots use the same cheap-only rule. There is no side lock or requirement for an earlier entry. Exactly $0.50 and equal asks are skipped.
- No new buys during the 90–105 second gap or after 195 seconds. Each entry slot is attempted at most once; an invalid/stale book, failed price gate, unknown fee schedule, insufficient visible depth, or insufficient available cash skips that slot. Buys are not partially filled.
- No percentage cap per entry or on aggregate open cost. Available paper cash, valid fees, fresh books, and enough visible ask depth for all 50 shares remain hard safeguards. The entry schedule is experimental and is not evidence of profitability.
- Before window close, a fresh matching best bid at or above $0.99 triggers paper TP, credited at a **synthetic $1/share with no exit fee or depth requirement**, per the requested accounting rule. This is not an executable return. At or below $0.01 bid, SL triggers and remains latched; remaining shares sell against visible bids, net of fees. Stop fills may be partial or below $0.01. Bid liquidity is shared across positions and persisted so it is not reused on restart. TP/SL stays active after the entry cutoff and while entries are paused.
- At window close, no further TP/SL fills occur; any remaining shares await official resolution at $1/$0. There are no model exits. This bot polls books; it cannot detect a price touched only between polls.
- The top dashboard cards summarize remaining UP/DOWN shares and share-weighted average entry before fees. Live asks and bids are for the current market only; earlier-window shares awaiting results are separately identified.
- The passive model audit records eligible forecasts and confirms official outcomes with two consistent checks. Those samples are for research only and cannot block, trigger, or close a trade.

The five-minute paper account originally started at $1,500. The cheap-only upgrade uses `invented-btc5m-cheap-only-tpsl-v7` and migrates the v6 ledger **without resetting** cash, positions, history, or the prior reset timestamp. Processed late slots are remapped to their new names to prevent duplicate fills. Later restarts restore normally. Historical expensive-side buys remain historical trades, not new cheap-only fills.

## Run

Node.js 22 or later, no Python model worker required:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to a file on persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup; no real order execution exists here.

Dashboard `/`; state `/api/state`; health `/api/healthz`. Missing executable marks are shown as unknown, not zero. Paper fills cannot reproduce real queueing, market impact, or guaranteed availability after latency.
