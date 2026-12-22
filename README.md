# BTC 5-minute fair-value edge paper bot

The service paper-trades Polymarket BTC five-minute UP/DOWN markets. It estimates settlement probability from recent Binance BTCUSDT movement relative to Polymarket’s official price-to-beat reference, then compares that estimate with fresh CLOB asks, bids, depth, and market fees. Binance is a movement proxy, not Chainlink settlement data. The service never connects to a wallet, signs, or submits live orders.

## Active strategy

- Recalculate UP and DOWN independently on every fresh Binance tick and CLOB update. Enter only when the conservative settlement estimate exceeds the executable ask plus taker fee by at least $0.05 per share. There is no fixed ask-price band or fixed trade-count limit.
- Size each buy using 10% Kelly from the estimated probability and all-in cost. Cap a single entry at 2% of settled equity and cumulative spend per five-minute window at 5%. Sizing compounds with settled equity, but never increases to recover a loss.
- Rearm each side after its estimated edge drops below $0.025. A later return to at least $0.05 can trigger another entry, subject to the exposure limits and visible depth.
- Sell into visible bids if the estimated advantage disappears, the position loses 35% of entry value, or a trailing stop activates after an 18% gain and gives back 12% from its peak (at least $0.04). Remaining shares settle normally.
- The requested deployment archives the full previous ledger and starts a clean $20,000 paper account. The active dashboard and ledger begin with no previous trades or open positions; the archive keeps the previous record.

The mobile dashboard shows current UP/DOWN probabilities and net edges, the window exposure budget, adaptive sizing limits, open-position risk, exits, recent closed trades, and paper equity. The probability estimate is not empirically calibrated or guaranteed; Binance spot is not Chainlink settlement data.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket market discovery, public CLOB books, and public Binance BTCUSDT data. Market fees and visible ask depth are used for simulated fills.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
