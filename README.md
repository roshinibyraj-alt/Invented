# BTC 5-minute CLOB dip-entry paper bot

The service trades Polymarket BTC five-minute UP/DOWN markets in paper mode using only CLOB prices. It does not read a BTC spot feed, connect to a wallet, sign, or submit live orders.

## Active strategy

- For each five-minute window, record the lowest UP and DOWN CLOB best asks during the first 20 seconds. Select only the side with the lower low; no fixed $0.48 threshold is used. A tie or missing opening data on either side produces no signal.
- Starting at second 20, check only the selected side every 10 seconds. Attempt a buy when its current best ask is at least $0.35 and below $0.90. A price outside that range skips that interval, not the whole window.
- Start with 10 shares. At 60-second checkpoints measured from the start of trading (first checkpoint at window second 80), if the selected side's best ask is strictly above $0.60, double the checkpoint buy and all later buy sizes (10 → 20 → 40 → 80...). A checkpoint at or below $0.60 does not change size.
- Paper taker buys use fresh visible ask depth and the current market fee schedule. The full scheduled share amount must be available below $0.90 and fit the available cash; otherwise that interval is skipped.
- Positions are held to official market resolution. There is no early take-profit or stop-loss.
- This strategy update preserves the existing paper ledger. Explicit ledger resets archive the prior ledger before starting a fresh $5,000 balance.

The mobile dashboard shows each side's CLOB best ask and opening low, the selected side, next 10-second check, next buy size and size checkpoint, entries, open-position floating P&L, recent settled trades, and paper equity. No BTC price feed is used.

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
