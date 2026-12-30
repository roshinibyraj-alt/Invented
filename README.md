# BTC 15-minute dip-recovery paper bot

This service paper-trades Polymarket BTC 15-minute UP/DOWN markets using only Polymarket CLOB prices and books. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- Track UP and DOWN CLOB asks independently from each 15-minute window open. Arm a side only when its best ask falls strictly below `$0.40`.
- Do not enter during the first 90 seconds. Keep tracking dips during that period.
- After 90 seconds, buy exactly 300 shares of the same side whose ask dipped when its fresh best ask is between `$0.70` and `$0.72`, inclusive.
- Allow at most one filled entry per window. The first side to complete its qualifying entry uses the slot; the opposite side is blocked for the rest of that window. A dip does not carry into a later window.
- Require a fresh matching book, full visible ask depth for all 300 shares at or below `$0.72`, and enough cash for the complete order plus fees. No partial buy is recorded.
- Trigger a stop when the held side's fresh best bid reaches `$0.50` or lower. Sell available visible bids at their actual prices and fees; any unsold shares remain open with the stop active and can settle at window end.
- Preserve historical first-entry and second-entry win rates on the dashboard. The second-entry bucket only reflects trades recorded before the one-entry-per-window rule; new windows can add only first entries.

The mobile dashboard displays live CLOB prices, WebSocket status, both side states, the 90-second entry delay, historical first/second-entry win rates, open positions, stop status, recent closed trades, realized P&L, and paper cash. Restoring this strategy archives the newer ledger and preserves its cash, trade history, and open positions while returning active stops to `$0.50`. This simulation is not a profitability guarantee.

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
