# BTC 5-minute pre-window maker-ladder paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The bot subscribes to the **upcoming BTC 5-minute market itself** during the preceding five-minute window and displays its live UP/DOWN best bid/ask quotes and last trades throughout that lead-in.
- Signal selection still uses only trades from the **final 10 seconds** before the target market starts; prices shown earlier are for visibility, not an early signal.
- A trade strictly above **$0.55** selects that side for the **same target market**. If both sides cross during the interval, the side whose qualifying trade occurred last is selected.
- If neither side crosses, the signal reverses the previous valid pre-start signal. If the feed did not cover the full 10 seconds, the bot skips that market and retains the previous valid signal. Before a first valid signal exists, it waits.
- At the beginning of that same market, the bot places paper post-only maker orders on the selected side: **300 shares at $0.49, then 100 shares each at $0.40, $0.30, and $0.25**. Rungs are independent.
- A rung fills only from later seller-initiated CLOB trade volume, after estimated displayed queue at that exact price is consumed. Partial fills are supported and recorded at the exact limit price. Simple price touches do not fill an order. If a rung would cross the current ask, the post-only order is rejected instead of treated as a maker fill.
- Maker fees are **$0** and no rebate income is assumed. Unfilled order remainder expires at that market's end. Filled shares stay open until official market resolution; there is no TP, SL, signal sale, or live order submission.
- The old paper ledger is archived. The active ledger is reset to **$5,000**, with no positions or trade history. A persistent reset marker prevents later restarts from resetting it again.

The mobile-first dashboard shows current-market UP/DOWN last trades, current bids and asks, and a separate upcoming-market card with that market’s live last/high prices throughout the full lead-in and the signal selected from its final 10 seconds. It also shows rung order/fill states, paper positions, history, and an equity chart.

### Paper-fill limitation

The fill model uses public seller-initiated trades and visible book snapshots to estimate queue progress. A public feed cannot expose the exact queue position or reproduce the effect a real order would have on the book, so simulated fills are not a guarantee of live execution.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The signal and order-fill inputs come from Polymarket's public CLOB market stream and order books. This app only simulates paper orders.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
