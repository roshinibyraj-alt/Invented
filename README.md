# BTC 5-minute momentum-to-beat paper bot

The service paper-trades Polymarket BTC five-minute UP/DOWN markets. It compares recent Binance BTCUSDT tick momentum with Polymarket’s official price-to-beat opening reference, then uses fresh Polymarket CLOB books for paper execution prices and depth. Binance is a movement proxy, not Chainlink settlement data. The service never connects to a wallet, signs, or submits live orders.

## Active strategy

- From the moment each five-minute window opens, calculate BTCUSDT velocity from the latest five seconds only. On each fresh tick, calculate a dynamic symmetric buffer from the mean absolute one-second BTCUSDT movement sampled over the trailing 15 seconds. Estimate settlement probability using that velocity, a bounded five-second momentum extension, remaining time, one-minute realized volatility, and the dynamic buffer. A projected side must reach a conservative estimated win probability of at least 65% before it can enter.
- From 0:00 elapsed until the window closes, either projected side may trigger when its fresh best ask is at least $0.05 and strictly below $0.40. The $0.40 value is an activation threshold; the taker sweep may pay up to $0.99.
- Fire once on each newly qualifying setup, independently by side, with at least five seconds between fires. A side rearms only after its full setup becomes false. Each side has a 10-fire limit, for up to 20 total fires per window.
- Each trigger spends up to $100 total including the market’s fees, using visible ask depth and a maximum sweep ask of $0.99. The eligible ask band controls activation; it does not cap later levels in the sweep. If visible depth is limited, the paper fill is partial.
- Positions remain open through official market resolution. There is no early take-profit or stop-loss.
- The requested paper-ledger reset archives the previous ledger and starts at $20,000. Future rule-version updates preserve paper history and open positions; reset only when explicitly requested.

The mobile dashboard shows five-second BTC momentum, the adaptive 15-second movement buffer, adjusted UP/DOWN beat levels, conservative estimated win probabilities, the 65% entry floor, active ask thresholds, each side’s CLOB best ask, trigger counts, open-position floating P&L, recent settled trades, and paper equity. The Gaussian estimate is not empirically calibrated or guaranteed; Binance spot is not Chainlink settlement data.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket market discovery and public CLOB books. It does not require a BTC feed or Chainlink/Binance credentials. Market fees and visible ask depth are used for paper fills.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
