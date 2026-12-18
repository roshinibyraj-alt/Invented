# BTC 5-minute directional-indicator paper bot

The service paper-trades Polymarket BTC five-minute UP/DOWN markets. Binance BTCUSDT spot and one-minute candles provide approximate indicator inputs; fresh Polymarket CLOB books provide paper execution prices and depth. The Binance feed is a spot proxy, not Chainlink settlement data. The service never connects to a wallet, signs, or submits live orders.

## Active strategy

- Approximate the published TradingView indicator weights: intrabar momentum 25%, probability acceleration 25%, volume pressure 20%, trend alignment 15%, RSI 10%, and breakout confirmation 5%. The higher weighted score selects direction; the technical score is not a calibrated win probability.
- Use Binance BTCUSDT aggregate-trade ticks and one-minute klines for the calculations. Require fresh data, a matching five-minute Binance candle open, and at least 22 completed one-minute candles; there is no fixed opening-volatility or time-left gate.
- A confirmed signal chooses the side and triggers one entry per window. The bot waits for the next fresh CLOB book snapshot to confirm execution, then sweeps visible asks on that side up to $0.99 per share. There is no price-edge gate after a signal.
- Cap total order cost, including actual fees, at 2.5% of available paper cash. Fill quantities and prices come from the visible ask levels, so shares vary with the available budget, price, and depth. Do not scale from the technical score, which is not a measured win rate.
- Positions remain open through official market resolution. There is no early take-profit or stop-loss.
- Replacing the previous CLOB dip strategy archives its complete ledger, clears active positions and history, and starts a fresh $5,000 balance. Subsequent restarts restore this new ledger without resetting it.

The mobile dashboard shows the current directional score, modeled side probability, signal/entry state, Binance feed status, each side's CLOB best ask, the next 2.5%-cash budget and estimated share count, filled ask levels, open-position floating P&L, recent settled trades, and paper equity. All published-rule calculations are approximations; exact Pine Script logic and profitability are not claimed.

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
