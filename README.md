# BTC 15-minute opposite-cheap-side paper bot

This service paper-trades Polymarket BTC 15-minute UP/DOWN markets using only Polymarket CLOB prices and books. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- Use 15-minute BTC UP/DOWN markets and wait until 9:00 elapsed before opening entry blocks.
- Open eight 45-second signal blocks from 9:00 through 14:15. A block remains active until its next boundary so a later fresh quote can still trigger it.
- Compare fresh UP and DOWN best asks. When the cheaper ask is strictly above `$0.20` and strictly below `$0.40`, immediately buy up to 300 shares of the opposite side. The purchased side does not need to be in the signal band.
- Allow at most three filled entries per window. Missed blocks do not count; a partial fill counts once.
- Simulate a marketable taker buy against visible asks and apply the market fee schedule. Thin depth or limited cash may result in a partial fill.
- Do not place take-profit or stop-loss orders. Hold filled shares until official market resolution.

The mobile dashboard displays live CLOB prices, WebSocket status, the active 45-second block, entries used out of three, open positions, recent closed trades, realized P&L, and paper cash. The strategy reset archives the previous ledger and starts a clean `$10,000` paper account. This simulation is not a profitability guarantee.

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
