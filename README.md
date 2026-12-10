# BTC 5-minute two-step price-recovery paper bot

The production entrypoint is the independent UP/DOWN recovery bot. The service is paper-only and never submits live orders.

## Active paper strategy

- Both UP and DOWN sides monitor Polymarket asks; there is no BTC candle filter. The first qualifying recovery trigger locks the window to that side, and the opposite side cannot enter until the next 5-minute window.
- Each side's $0.40, $0.30, and $0.20 dip levels arm independently after the ask falls strictly below the level.
- Each armed dip has a 200-share first trigger at or above $0.50 and a separate 400-share add-on at or above $0.65. If all three dips are armed, the stages can trigger together for 600 first-stage shares and 1,200 add-on shares.
- The window allows up to six entries totaling 1,800 shares on the locked side. Each order is all-or-none, waits 500 ms for a fresh book, shares visible depth with other simultaneous paper fills, respects the $0.99 ask ceiling, and charges the venue fee schedule.
- Positions remain open until the official market resolution. The one-side lock, $0.99 ceiling, and paper-only mode are unchanged.
- The previous paper ledger is archived; the new ledger starts at **$5,000** with empty trade history, no positions, and a persistent reset marker.

## Prospective 3:30 shadow comparison

At startup, a persistent marker schedules a paper-only comparison from the next complete five-minute window. The active bot continues to take the same entries. The shadow includes recorded fills opened before 210 seconds, excludes later fills, and compares realized net P&L after recorded fees. It submits no orders and does not change the account's cash, positions, or active strategy. Historical fill/open timestamps are used as the cutoff proxy; exact pre-fill trigger times are not retained.

This is an experimental heuristic, not a forecast or evidence of profitability. Paper fills cannot reproduce queue position or market impact.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
