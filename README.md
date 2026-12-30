# BTC 15-minute dip-recovery paper bot

This service paper-trades Polymarket BTC 15-minute UP/DOWN markets using only Polymarket CLOB prices and books. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- Track UP and DOWN CLOB asks independently from each 15-minute window open. Arm a side only when its best ask falls strictly below `$0.40`.
- Do not post entry orders during the first 30 seconds. Keep tracking dips during that period.
- After 30 seconds, when that same side's ask reaches `$0.70` or higher, post a resting limit buy for 300 shares at `$0.50`; there is no upper trigger-price cap.
- Allow one UP and one DOWN entry per window; one side does not block the other. A dip does not carry into a later window.
- Fill only when a fresh matching ask reaches `$0.50` or lower and the book shows depth for all 300 shares at or below the limit. Record all shares at exactly `$0.50`, with the applicable market fees. Do not record partial fills; expire unfilled orders at window end.
- Trigger a stop for new positions when the held side's fresh best bid reaches `$0.20` or lower. Sell available visible bids at their actual prices and fees; any unsold shares remain open with the stop active and can settle at window end.
- Split first-entry and second-entry win rates on the dashboard. The displayed counts include stopped or officially resolved trades.

The mobile dashboard displays live CLOB prices, WebSocket status, both side states, the 30-second entry delay, resting limit orders and their fill status, first/second-entry win rates, open positions, stop status, recent closed trades, realized P&L, and paper cash. Strategy updates preserve the existing paper history and cash; open positions are migrated to the new `$0.20` stop. This simulation is not a profitability guarantee.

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
