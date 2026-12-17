# BTC 5-minute autonomous probability paper bot

The service estimates BTC five-minute UP/DOWN settlement probabilities, compares each estimate with executable Polymarket asks and fees, and learns from confirmed outcomes. It is paper-only and never connects to a wallet, signs, or submits live orders.

## Active strategy

- The model uses only the authenticated Polymarket Chainlink Data Streams BTC/USD feed for spot, momentum, volatility, and final-minute TWAP projection, plus Polymarket's official opening reference. Binance fallback is disabled. It waits when credentials, fresh Chainlink ticks, ten minutes of Chainlink history, the opening reference, or fresh market books are unavailable.
- One decision is made per window with 60–120 seconds remaining. The model compares conservative UP/DOWN probabilities with visible best asks plus the market's taker-fee schedule. It abstains unless one side has at least a 3¢ conservative edge after fees.
- A paper market buy sweeps fresh visible ask depth and applies the active taker-fee schedule. There is no price-only "cheap token" gate.
- Position sizing uses one-quarter Kelly, capped at 1% of settled capital per window and 5% total unresolved exposure. Cash, visible depth, and the caps can reduce the size.
- Positions are held to official market resolution; there is no early take-profit or stop-loss.
- The model records one forecast per window in the 60–120-second decision range and updates its regularized logistic calibration only after official outcomes are confirmed. It retains raw, learned, and candidate Brier scores for chronological validation. Provisional paper entries require at least 40 paired forecasts, the candidate to beat the raw model by at least 0.003 Brier points, and candidate Brier below 0.300. Candidate Brier below 0.250 is labeled fully validated against the 50/50 baseline; scores from 0.250 to 0.300 remain clearly labeled provisional.
- The previous paper ledger is archived before a fresh $5,000 balance is created.

The mobile-first dashboard shows the model's probabilities and conservative edges, Chainlink feed readiness, calibration sample count and Brier scores, open positions, settled win/loss reviews, and paper equity. The current probability engine is a model estimate rather than a pre-trained market-validated predictor; warm-up and online calibration do not establish a profitable edge.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app requires `POLYMARKET_CLOB_API_KEY`, `POLYMARKET_CLOB_SECRET`, `POLYMARKET_CLOB_PASSPHRASE`, and `POLYMARKET_CHAINLINK_API_KEY` for the authenticated Chainlink stream. It uses Polymarket's public opening-reference endpoint and public visible CLOB books. Without these credentials or a fresh Chainlink history, the model blocks entries; it never switches to Binance.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
