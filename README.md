# BTC 5-minute price-rung paper bot

The service runs an independent UP/DOWN CLOB price-rung strategy in paper mode. It does not connect to a wallet, sign, or submit live Polymarket orders.

## Active strategy

- The bot waits 1 minute after each 5-minute window opens, then monitors UP and DOWN best asks independently.
- When a side's best ask is strictly above $0.50/$0.60/$0.70/$0.80/$0.90, it places a 100-share limit order at $0.40/$0.50/$0.60/$0.70/$0.80 respectively. Each rung can be placed once per side per window.
- A paper fill requires a fresh best ask at least $0.01 below the order limit. Visible ask depth confirms available shares, but each fill is recorded at the exact posted rung price; resting-buy fees are zero.
- At 4:00, the bot stops entry and cancels unfilled orders. If neither side crossed above $0.90 by then, it sells all open shares at visible bids. Otherwise, it holds positions unless a held side's best bid falls below $0.90 during the final minute, when it sells all open positions.
- Sells use visible bid depth and the market's taker-fee schedule. Any shares still open at the end settle at the official $1/$0 outcome.
- The previous paper ledger is archived before the bot starts with a clean $5,000 balance.

The mobile-first dashboard shows current best asks and bids, active rungs, open positions, realized results, paper equity, and the equity chart. The simulation cannot observe queue position or every trade; visible depth does not guarantee that a live order would fill.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket's public market data and visible CLOB books. It does not start a BTC spot-data feed for this strategy.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
