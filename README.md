# BTC 5-minute all-day candle-color paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The same rules run every day; there is no separate weekend mode or weekday time window.
- At the start of each 5-minute window, immediately buy 200 shares in the direction of the previous closed 5-minute candle: green means UP and red means DOWN.
- On minutes 2–4, keep the inverse 1-minute rule: green buys DOWN and red buys UP. Size those entries at 200 shares on the side matching the previous 5-minute candle, and 100 shares on the other side. A 1-minute doji inherits the previous effective 1-minute color.
- Minutes 2–4 require the selected side's best ask to be at or below $0.50. If it is higher at signal time, wait up to 60 seconds for it to fall to $0.50 or lower; skip that stage if it does not.
- All entries use fresh visible ask depth, available paper cash, and the market's variable taker fees. Minute 1 has no $0.50 price gate.
- Open shares have no take-profit or stop-loss and settle using the official market outcome.
- The prior ledger is archived, then this requested strategy starts with a fresh **$5,000** paper account.

The mobile-first dashboard shows the previous 5-minute candle, all five 1-minute candles, the immediate minute-1 entry and gated minute-2–4 entries, positions, history, and an equity chart.

### Paper-fill limitations

Paper fills use visible ask depth but do not model order-book queue position or guarantee actual fills. Candle-color patterns are an experiment, not evidence of a predictive edge.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket's public CLOB market stream and Binance BTC spot candles. It only simulates paper orders.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
