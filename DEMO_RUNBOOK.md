# BTC 5-minute two-step recovery paper bot

1. This service is paper-only. It does not submit live orders.
2. The previous fully closed Binance BTCUSDT 5-minute candle allows UP after green and DOWN after red. A doji inverts the immediately preceding candle; two consecutive dojis block entries.
3. On the allowed side, each ask must dip strictly below $0.40, $0.30, or $0.20 to arm its level.
4. Each armed level has a first 200-share trigger at or above $0.55 and a separate 200-share add-on at or above $0.70. All three levels can trigger together: 600 shares per stage, up to 1,200 shares total in a window.
5. The first trigger locks the window to that side. Opposite-side entries are blocked for that window.
6. Each 200-share entry fills all-or-none after the 500 ms paper book delay, using shared remaining visible ask depth up to the $0.99 maximum ask and the applicable fee schedule. Positions settle at official market resolution.
7. The prior ledger is archived on the strategy update. The new paper ledger begins at $5,000 with empty history and positions, and a persistent reset marker. If the preceding deployment already created a $1,500 ledger, a one-time $3,500 increase preserves trades and positions recorded after that deployment.
8. Dashboard: `/`. State: `/api/state`. Health: `/api/healthz`. Keep `PAPER_LEDGER_PATH` on persistent storage mounted at `/data`.
