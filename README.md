# BTC 5-minute weekday/weekend paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The mode uses each 5-minute market's start time in **Australia/Brisbane**.
- **Weekday mode:** Monday 10:00 through Friday 15:00. A green previous closed 5-minute BTC candle selects UP; red selects DOWN. In the first three 1-minute candles, matching stages buy 100 shares, another 100 shares, then 300 shares. Dojis inherit the previous effective candle color.
- **Weekend/off-hours mode:** every time outside the weekday interval. Each matching 1-minute stage places a resting **$0.40 limit buy on the side opposite the candle-pattern signal**, using the same 100/100/300 sizes. Orders remain open until filled or the 5-minute market ends.
- Weekend limits fill only when fresh visible asks are at or below $0.40. The simulator records the observed ask price, so a price below $0.40 is a better fill. It supports partial fills and reserves cash for outstanding limits. Immediate marketable fills include variable taker fees; later resting fills assume no taker fee. Queue position is not modeled.
- Open shares have no take-profit or stop-loss and settle using the official market outcome.
- The prior ledger is archived, then this requested strategy starts with a fresh **$5,000** paper account.

The mobile-first dashboard shows the active weekday/weekend schedule, the previous 5-minute candle, all five 1-minute candles, stage signals, weekend limit orders, positions, history, and an equity chart.

### Paper-fill limitations

Weekend fills use visible ask depth but do not model order-book queue position or guarantee actual fills. Candle-color patterns are an experiment, not evidence of a predictive edge.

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
