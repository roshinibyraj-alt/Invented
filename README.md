# BTC 15-minute EMA crossover paper bot

The service paper-trades Polymarket BTC 15-minute UP/DOWN markets using closed Binance one-minute 9/21 EMA signals. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- At each 15-minute window open, use the latest valid closed Binance candle to determine the active EMA bias: EMA 9 above EMA 21 signals UP; EMA 9 below EMA 21 signals DOWN.
- The first entry in each window buys exactly 300 shares only when the entire visible ask-depth fill is at or below `$0.35`. If price or depth does not qualify, keep waiting through the window; a newer opposite crossover replaces the pending first-entry signal.
- After the first fill, each later closed-candle EMA crossover retains the existing behavior: try to close opposite-side positions only when a full-depth sale is net profitable after fees, then buy 300 shares on the new signal. These later entries do not use the `$0.35` first-entry cap and each signal remains actionable for 30 seconds.
- Positions not sold by a profitable reversal remain open through official Polymarket settlement.

The dashboard shows the current EMA bias, the `$0.35` opening-entry cap and pending status, crossover activity, open positions, recent closed trades, and paper equity. Full-size fills depend on visible CLOB depth and current fees. This paper simulation is not a profitability guarantee.

The existing permanent-reset marker, paper balance, history, and open positions are preserved by this update; no reset is performed.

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
