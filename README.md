# BTC 15-minute EMA crossover paper bot

The service paper-trades Polymarket BTC 15-minute UP/DOWN markets using closed Binance one-minute 9/21 EMA signals. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- At each 15-minute window open, use the latest valid closed Binance candle to determine the active EMA bias: EMA 9 above EMA 21 signals UP; EMA 9 below EMA 21 signals DOWN.
- Do not open positions during the first 2 minutes of each 15-minute window. At 2:00, normal entry checks start; this is not an end-of-entry cutoff.
- Wait until the signaled side's fresh best ask is at or below `$0.35`, then buy exactly 300 shares on the opposite side only when every ask level consumed is at or below `$0.70`. If the opposite ask is higher, keep waiting for it to fall. Require fresh quotes, full visible ask depth, and enough cash including fees; partial buys are not recorded. The opening-bias signal can wait through the window; later crossover signals remain actionable for 30 seconds.
- While a 15-minute window is open, trigger a stop when the held side's best bid is at or below `$0.30`. Sell the full position across visible bids; if full depth is unavailable, keep the stop pending and retry on fresh books. The fill may be below `$0.30`.
- After a crossover entry fully fills, sell all open positions on the opposite side in that window regardless of profit or loss, provided fresh visible bid depth covers all shares. If the full-depth exit is unavailable, keep those positions open. A crossover buy that does not fill does not trigger an exit.
- Positions not sold after a filled crossover remain open through official Polymarket settlement.

The dashboard shows the current EMA bias, the first-two-minute entry pause, the `$0.35` signal-side trigger, the `$0.70` opposite-side ask cap, the `$0.30` bid stop, pending status, crossover activity, open positions, recent closed trades, and paper equity. Full-size fills depend on visible CLOB depth and current fees. A stop can fill below its trigger or wait for sufficient depth. This paper simulation is not a profitability guarantee.

The active paper ledger is preserved across the stop-loss release; no history reset or archive is performed.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket market discovery, public CLOB books, and public Binance BTCUSDT data. Market fees and visible ask depth are used for simulated fills.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
