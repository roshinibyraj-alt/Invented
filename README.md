# BTC 5-minute pre-open single-entry paper bot

The service runs a paper-only BTC 5-minute strategy. It does not sign or submit live Polymarket orders.

## Active strategy

- The bot subscribes to the **upcoming BTC 5-minute market itself** during the preceding five-minute window and displays its live UP/DOWN best bid/ask quotes and last trades throughout that lead-in.
- Signal selection uses trades from the target market’s **final 10 seconds**, then freezes when one second remains before that market opens. Prices shown earlier are for visibility, not an early signal.
- A trade strictly above **$0.55** selects that side for the **same target market**. If both sides cross during the interval, the side whose qualifying trade occurred last is selected.
- If neither side crosses, the signal reverses the previous valid pre-start signal. If the feed did not cover the signal interval, the bot skips that market and retains the previous valid signal. Before a first valid signal exists, it waits.
- In the final second before the target market opens, the bot sweeps visible asks on the selected side for **up to 300 shares**. It records actual visible-depth fills and applies the market’s variable taker fees.
- If the executable best bid reaches **$0.15 or lower**, the bot sells against visible bids with taker fees. It retries unsold shares on later fresh books; any remainder settles at official resolution.
- The strategy remains paper-only. On this strategy change, the active $5,000 ledger, resolved history, and filled positions are preserved; unfilled maker-ladder remainders are cancelled.

The mobile-first dashboard shows current-market UP/DOWN last trades and quotes, the upcoming market’s live lead-in prices, signal and entry state, single-entry fills and fees, stop-sale status, paper positions, history, and an equity chart.

### Paper-fill limitation

The paper fill model sweeps the visible ask or bid depth available in a market-book snapshot and applies the market’s displayed taker fee schedule. It cannot reproduce latency, hidden liquidity, book changes during execution, or the effect of a real order on the book, so simulated fills are not a guarantee of live execution.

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
