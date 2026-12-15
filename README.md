# BTC 5-minute sample-trained probability paper prototype

The service runs a paper-only BTC UP/DOWN prediction prototype based on `philippotiger/btc-5min-polymarket-predictor`. It does not connect to a wallet, sign, or submit live Polymarket orders.

## Active strategy

- The LightGBM classifier estimates whether an outcome-token midpoint reaches $0.75 before expiry. The $0.75 value is a prediction target, not a take-profit.
- UP and DOWN are scored independently. On a side's first midpoint at or below $0.35, the bot places a simulated taker buy only when its probability is at least 0.63.
- Each side can enter once per 5-minute market, with up to $10 notional from a shared $5,000 paper balance.
- Paper buys consume visible CLOB ask depth and apply the market fee schedule. Filled positions are held to official resolution: $1 per winning share or $0 per losing share.
- The former paper ledger is archived once before the new strategy starts with a clean $5,000 balance.

The mobile-first dashboard shows current UP/DOWN probabilities, entry prices, open positions, settlement history, the equity chart, and validation results.

### Experimental model limitations

The public repository did not contain trained model weights, so this prototype was retrained on its included sample (266 markets and 205 entry snapshots). A chronological 41-market holdout produced 0.642 ROC-AUC and no predictions at the 0.63 threshold. This does not support the upstream repository's advertised 85% precision claim. UP/DOWN mirroring and this service's reconstructed live features have not been validated against the upstream data collector. Do not use the paper results as a live-performance estimate.

Paper taker fills use only visible CLOB asks and the detected market fee schedule. They do not guarantee equivalent live execution.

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
