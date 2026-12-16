# BTC 5-minute opposite-side market-rung paper bot

The service runs a two-sided BTC 5-minute CLOB strategy in paper mode. It does not connect to a wallet, sign, or submit live Polymarket orders.

## Active strategy

- The bot waits 1 minute after each 5-minute window opens, then monitors UP and DOWN best asks independently.
- When a side reaches or exceeds a $0.50/$0.60/$0.70/$0.80/$0.90 trigger, the bot immediately buys 100 shares of the opposite token at market. Each trigger-side rung can fire once per window.
- Paper market buys sweep fresh visible asks, record actual ask prices, apply the active taker-fee schedule, and cancel any unfilled immediate-or-cancel remainder.
- At 4:00, the bot stops new entries. During the final minute, it sells a position only when that side's best bid is between $0.50 and $0.90 inclusive. If the bid is below $0.50, it waits for recovery into the range; bids above $0.90 remain open.
- Sells use visible bid depth and the market's taker-fee schedule. Any shares still open at the end settle at the official $1/$0 outcome.
- The previous paper ledger is archived before the bot starts with a clean $5,000 balance.

The mobile-first dashboard shows current best asks and bids, market-buy attempts, open positions, realized results, paper equity, and the equity chart. Paper depth and execution can differ from live fills because of latency and market impact.

## Run

Node.js 22 or later:

```sh
npm test
npm start
```

Set `PAPER_LEDGER_PATH` to persistent storage (Railway volume mounted at `/data`). `PORT` defaults to 3000. Setting `LIVE_TRADING=true` refuses startup. Dashboard `/`; state `/api/state`; health `/api/healthz`.

The app uses Polymarket's public market data and visible CLOB books. It does not start a BTC spot-data feed for this strategy.

## Protected full-history export

`GET /api/admin/history-export` returns the complete paper trade history in pages, plus open positions on the first page. It is disabled unless Railway has the secret variable `PAPER_HISTORY_EXPORT_TOKEN`. When enabled, requests must use `Authorization: Bearer <token>`; tokens in query strings are not accepted. The response is marked no-store. The default page size is 500; `offset` and `limit` can be used to fetch later pages, up to 1,000 records per page.
