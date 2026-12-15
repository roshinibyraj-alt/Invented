# BTC 5-minute configured direct-move paper bot

The service runs a paper-only adaptation of the configured direct BTC-move mode from `jinwovo/polymarket-btc-updown-jury-bot`. It does not connect to a wallet, sign, or submit live Polymarket orders.

## Active strategy

- BTC's move from the current 5-minute window open selects UP or DOWN. The source's configured range-position override is retained.
- The entry window starts at 100 seconds and ends at 240 seconds; DOWN entries stop at 200 seconds. At least 30 seconds must remain.
- At most one entry is allowed per window. The configured fixed stake is $10 notional.
- Entry filters include the configured minimum BTC and CLOB samples, ask difference, entry-price range, ask drift, 20-second BTC movement, 75-second trend alignment, Bollinger position, and price-path R² thresholds.
- Paper buys consume visible CLOB ask depth and deduct the market's taker fee. The position is held to official resolution: $1 per winning share or $0 per losing share.
- The old paper ledger is archived before the new strategy starts with a clean $5,000 balance.

The mobile-first dashboard shows the BTC move, current signal, filter measurements, best asks, open positions, history, and equity chart.

### Paper-fill limitations

Paper fills use the visible asks returned by the CLOB book and apply the configured fee formula. They do not guarantee an equivalent live fill. The source project describes additional jury behavior in its README; this service follows its configured direct-move mode instead.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket's public market data, visible CLOB books, and Binance BTC spot data. It only simulates paper orders.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
