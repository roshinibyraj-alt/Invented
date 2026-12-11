# BTC 5-minute candle-value paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The most recent fully closed Binance BTCUSDT 15-minute spot candle sets the side for each following five-minute window: green allows UP only; red allows DOWN only. A doji, missing candle, or candle older than 15 minutes blocks entries.
- The existing Chainlink-aligned, time-aware model estimates the probability of each 5-minute outcome from spot-to-beat distance, time remaining, recent BTC movement, and uncertainty-aware mean reversion. It remains an experimental, uncalibrated estimate.
- The selected side may be bought when its best ask is strictly below **$0.50**, or when its conservative model probability exceeds the executable ask plus the market taker fee. The two tests are alternatives; the $0.50 trigger does not depend on model readiness.
- Each entry is an all-or-none paper taker sweep of **100 shares** using fresh visible asks and the market fee schedule. The bot allows at most **five successful buys per five-minute window**, with at least **15 seconds** between successful buys. Available cash and visible depth can prevent an entry.
- There is no take-profit, stop-loss, flip, or recovery entry. Open shares remain until official market resolution and settle at $1 or $0 per share.
- The previous paper ledger is archived. The active ledger is reset to **$5,000**, with no positions or trade history, and a persistent reset marker prevents subsequent restarts from resetting it again.
- The model-based value gate uses Polymarket PolyBolt's authenticated Chainlink price stream. Add `POLYMARKET_CLOB_API_KEY`, `POLYMARKET_CLOB_SECRET`, `POLYMARKET_CLOB_PASSPHRASE`, and `POLYMARKET_CHAINLINK_API_KEY` to the Railway service variables to enable it. Do not paste credentials into chat. Until all four are present and the Chainlink stream is fresh, the model stays in `WAITING`; the independent below-$0.50 entry rule remains active.

The dashboard shows the current 15-minute candle, selected direction, model values and entry checks, five-minute window buy count, paper positions, outcomes, and equity curve. It labels the model as experimental; the strategy is not evidence of profitability.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The live Chainlink price feed uses Polymarket's authenticated [PolyBolt channel](https://docs.polymarket.com/migrate/rtds-to-polybolt). Its CLOB API credentials and Chainlink Data Streams key belong in Railway's secret variables, never in source control or chat.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
