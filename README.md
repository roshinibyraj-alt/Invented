# BTC 5-minute one-minute-pattern paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The previous fully closed Binance BTCUSDT 5-minute spot candle selects the side for the current 5-minute Polymarket window: green selects **UP**, red selects **DOWN**. A 5-minute doji inherits the nearest earlier non-doji 5-minute candle.
- The bot monitors the first three closed Binance 1-minute candles in that market window. If the previous 5-minute candle was green, red triggers a 100-share UP buy, red-red triggers another 100-share UP buy, and red-red-green triggers another 300-share UP buy. If the previous 5-minute candle was red, the exact opposite color sequence buys DOWN.
- A 1-minute doji counts as the previous effective candle color. The dashboard prints all five 1-minute candles in the current window, including forming candles and OHLC values; only the first three closed candles can trigger entries.
- Each matching stage can buy once. Each all-or-none paper taker sweep requires a fresh visible ask book, the market fee schedule, enough depth, and available cash. There is no entry price cap or model-value gate. A qualifying stage retries for up to one minute after its signal candle closes.
- There is no take-profit, stop-loss, flip, or recovery entry. Open shares remain until official market resolution and settle at $1 or $0 per share.
- The previous paper ledger is archived. The active ledger is reset to **$5,000**, with no positions or trade history, and a persistent reset marker prevents subsequent restarts from resetting it again.

The dashboard shows the previous 5-minute candle, all five 1-minute candles in the current window, the three stage states, Polymarket prices, paper positions, outcomes, and equity curve. The strategy is experimental and is not evidence of profitability.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The candle colors come from Binance BTCUSDT spot klines. Order-book prices and visible depth come from Polymarket's CLOB; this bot only simulates taker fills.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
