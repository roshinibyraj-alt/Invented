# BTC 5-minute reversed band paper bot

The service paper-trades Polymarket BTC five-minute UP/DOWN markets. It never connects to a wallet, signs, or submits live orders.

## Active strategy

- Wait 30 seconds after each five-minute window opens.
- An UP or DOWN signal-side best ask in the `$0.65–<$0.68` band triggers a buy of the opposite token. The band applies to the signal-side quote only; the opposite-side buy uses its current fresh ask without that band. The buy still requires full requested share depth and sufficient paper cash.
- The first signal can come from either side. After a fill, the just-bought side becomes the next signal side, so purchased sides alternate.
- Normal sizes descend by entry: `80, 40, 20, 10, 5` shares. A completed window with at least two entries and negative combined net P&L activates recovery sizing of `800, 400, 200, 100, 50` shares in later windows.
- Keep recovery sizing until realized net P&L since activation covers the triggering loss plus `$20`; normal sizing resumes on the following window.
- Entries 1 and 2 have a market-simulated stop when best bid reaches `$0.36` or lower. Entries 3–5 have no stop or take-profit and remain open for official resolution.

The dashboard shows the signal-side band, opposite-side buy mapping, descending size ladders, open positions, recovery progress, recent closed trades, and paper equity. Full-size fills depend on visible CLOB depth and current fees. This paper simulation is not a profitability guarantee.

The side-and-sizing update migrates the existing ledger in place. It preserves the balance, closed history, recovery progress, reset marker, and open positions; the new mapping applies only to future entries. A new full window is required before the new entry rule can trade.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket market discovery, public CLOB books, and public Binance BTCUSDT data. Market fees and visible ask depth are used for simulated fills.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
