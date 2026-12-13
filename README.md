# BTC 5-minute buzzer paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- During the final **60 seconds** of each BTC 5-minute market, the first UP or DOWN Polymarket CLOB **last-trade price from $0.10 through $0.91 inclusive** activates the ladder.
- The activation rule uses CLOB prices only. BTC spot, volatility, volume, and the official opening reference do not gate entries.
- On qualification, it places UP and DOWN resting paper limits at **$0.30, $0.20, and $0.10**, with **200 shares per rung**.
- At activation, any rung whose limit is at or above that side’s observed price fills at the observed price. For later crossings, the paper model requires the price to remain at or below the rung for 250 ms. Buy fills do not cancel any opposite-side rung.
- After a buy fill, the bot places a resting $0.85 limit sell for the filled shares on that side. Additional same-side fills increase the resting sell quantity; opposite-side buys remain active. The paper model sells at $0.85 when the fresh best bid stays at or above that level for 250 ms. Unsold shares settle at official market resolution.
- Marketable-at-activation buys use the market’s variable taker fee. Resting buy and sell fills assume no taker fee; rebates are not included. The simulator assumes full fills and does not model queue position or book depth.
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
