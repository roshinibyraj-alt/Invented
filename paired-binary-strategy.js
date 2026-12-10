'use strict';

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-paired-binary-tp-v1',
  version: 1,
  name: 'BTC 5m · Paired UP/DOWN with $0.75 limit take-profit',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Polymarket UP/DOWN CLOB order books',
  windowMs: 300_000,
  sharesPerSide: 200,
  combinedEntryPriceLimit: 1.01,
  maxPricePerLeg: 0.99,
  quoteFreshnessMs: 2_000,
  takeProfitLimitPrice: 0.75,
  fillPolicy: 'BOTH_LEGS_ALL_OR_NONE',
  entryRule: 'During the next live 5-minute window, buy exactly 200 UP shares and 200 DOWN shares only when both fresh executable ask books are available and the sum of the two actual weighted-average fill prices is at most $1.01. Both legs must fully fill from visible ask depth and available fee-inclusive cash; otherwise neither leg is recorded and the bot waits for another quote.',
  takeProfitRule: 'After the paired entry, place a 200-share $0.75 limit-sell order for each side. A paper limit sell fills only against fresh visible bids at or above $0.75, net of the official market fee. After one side fully fills its take-profit, cancel the remaining take-profit on the opposite side and hold that remaining position through official resolution.',
  resolutionRule: 'Any shares not sold by the $0.75 limit orders settle against the official Polymarket outcome at the end of the 5-minute window. Partial take-profit fills remain recorded and the unsold remainder settles at resolution.',
  executionRule: 'Paper-only execution uses fresh order-book asks and bids, exact visible depth, full-size paired entry, fee-inclusive cash checks, and no assumed fills when the book cannot support them. Limit-sell executions use only visible bid depth priced at or above $0.75.',
  warning: 'Experimental paper strategy, not a live-order bot or a guarantee of profit. The $1.01 pair-price gate excludes exchange fees; fees are charged separately and included in ledger P&L.',
});

module.exports = STRATEGY;
