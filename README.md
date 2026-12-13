# BTC 5-minute buzzer paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- During the final **20 seconds** of each BTC 5-minute market, the first UP or DOWN Polymarket CLOB **last-trade price from $0.10 through $0.91 inclusive** activates the ladder.
- The activation rule uses CLOB prices only. BTC spot, volatility, volume, and the official opening reference do not gate entries.
- On qualification, it places UP and DOWN resting paper limits at **$0.30, $0.20, and $0.10**, with **200 shares per rung**.
- At activation, any rung whose limit is at or above that side’s observed price fills at the observed price. For later crossings, the paper model requires the price to remain at or below the rung for 250 ms. A fill cancels only the opposite rung at the same price.
- Marketable-at-activation fills use the market’s variable taker fee. Later resting fills assume no taker fee; rebates are not included. Filled shares remain open until official market resolution; there is no stop-loss or take-profit.
- This update preserves the existing paper balance, history, open positions, and resting orders; it does **not** reset history.

The mobile-first dashboard shows the CLOB trigger band and trigger details, UP/DOWN CLOB prices, rung fills, positions, history, and an equity chart.

### Paper-fill limitation

The price-touch model assumes all 200 shares fill at the observed token price when the condition is met. It does not validate available depth, queue position, or actual resting-order execution and is not a guarantee of live fills.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The strategy uses Polymarket's public CLOB market stream. This app only simulates paper orders.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
