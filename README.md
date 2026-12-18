# BTC 5-minute directional-indicator paper bot

The service paper-trades Polymarket BTC five-minute UP/DOWN markets. Binance BTCUSDT spot and one-minute candles provide approximate indicator inputs; fresh Polymarket CLOB books provide paper execution prices and depth. The Binance feed is a spot proxy, not Chainlink settlement data. The service never connects to a wallet, signs, or submits live orders.

## Active strategy

- Approximate the published TradingView indicator weights: intrabar momentum 25%, probability acceleration 25%, volume pressure 20%, trend alignment 15%, RSI 10%, and breakout confirmation 5%. Use a 70/100 balanced technical-confirmation threshold. The score is not a calibrated win probability.
- Use Binance BTCUSDT aggregate-trade ticks and one-minute klines for the calculations. Require a fresh stream, a matching five-minute Binance candle open, at least 22 closed one-minute candles, a 15-second opening stabilization period, and an opening-range ATR guard.
- Starting at second 20, evaluate every 10 seconds until fewer than 90 seconds remain. Require the selected side's modeled probability to be 40%–55%, apply a 5-percentage-point uncertainty haircut, and require at least 3¢ estimated edge after the actual Polymarket fee schedule.
- Buy at most 10 shares once per window. Do not increase size based on the technical score; that score is not a measured win rate. If the score, data freshness, price edge, visible depth, fee schedule, or available cash does not meet the rules, skip that interval.
- Positions remain open through official market resolution. There is no early take-profit or stop-loss.
- The indicator strategy migration archives the previous ledger and preserves its cash, open positions, closed history, and balance; it does not reset the account. Explicit ledger resets archive the prior ledger before starting a fresh $5,000 balance.

The mobile dashboard shows the current directional score, modeled side probability, conservative edge, Binance feed status, each side's CLOB best ask, next check, fixed size, entries, open-position floating P&L, recent settled trades, and paper equity. All published-rule calculations are approximations; exact Pine Script logic and profitability are not claimed.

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
