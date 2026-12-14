# BTC 5-minute timed-entry recovery paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The same rules run every day; there is no separate weekend mode or weekday time window.
- A green previous closed 5-minute candle selects UP; a red candle selects DOWN.
- At 0:30, 1:00, and 1:30 after the window opens, buy 200 shares on the selected side if its best ask is strictly below $0.40. At 2:30, buy any remaining scheduled entries regardless of price, using visible asks, taker fees, available depth, and paper cash. Base entries total no more than 600 shares.
- Starting at 2:30, monitor the selected side's best bid until the window closes. The first bid strictly below $0.40 triggers one opposite-side recovery buy.
- Size recovery from visible opposite-side ask depth and current variable taker fees so that it covers filled base-entry costs and fees plus a $10 net target if the opposite side wins. Skip it if the $5,000 paper balance cannot fund the target.
- Open shares have no take-profit or stop-loss and settle using the official market outcome.
- Strategy updates preserve the current paper ledger, positions, and history.

The mobile-first dashboard shows the previous 5-minute candle, the timed entry schedule, recovery-monitor status, positions, history, and an equity chart.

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
