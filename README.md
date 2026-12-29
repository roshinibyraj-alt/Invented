# BTC 15-minute dip-recovery paper bot

This service paper-trades Polymarket BTC 15-minute UP/DOWN markets using only Polymarket CLOB prices and books. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- Track UP and DOWN asks independently.
- Arm the `$0.40` rung after its side's best ask falls strictly below `$0.40`; arm the next rungs below `$0.35`, `$0.30`, `$0.25`, `$0.20`, `$0.15`, `$0.10`, and `$0.05`.
- After a rung arms, buy that same side when its fresh best ask recovers into the inclusive `$0.55–$0.60` band. The rung sizes are 100, 200, 300, 400, 500, 600, 700, and 800 shares, respectively.
- Allow each rung to fill once per 15-minute window. After the first fill, lock additional entries to the purchased side.
- Require a fresh matching order book, full visible ask depth for the rung, and enough paper cash for the full cost and fees. Simulated fills consume asks only through `$0.60`; partial positions are not recorded.
- Do not sell positions within the window. Hold filled rungs to the official Polymarket market resolution.

The mobile dashboard displays live CLOB prices, WebSocket status, armed and filled rungs, the side lock, open positions, recent closed trades, realized P&L, and paper cash. Replacing the previous strategy archives the old ledger and carries its full balance, closed history, and open positions forward; it does not reset the paper account. This simulation is not a profitability guarantee.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket market discovery, the public CLOB WebSocket/books, and market fee schedules for simulated fills. It does not use Binance or another BTC spot feed to select a side.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
