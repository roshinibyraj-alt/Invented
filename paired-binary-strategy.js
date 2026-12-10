'use strict';

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-paired-binary-tp-v1',
  version: 4,
  name: 'BTC 5m · Pre-window paired UP/DOWN with adaptive ask sweep',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Polymarket UP/DOWN CLOB order books',
  windowMs: 300_000,
  sharesPerSide: 200,
  preWindowScanMs: 60_000,
  preWindowEntryDeadlineMs: 30_000,
  maxSlippagePerSide: 0.02,
  maxPricePerLeg: 0.99,
  quoteFreshnessMs: 2_000,
  takeProfitLimitPrice: 0.75,
  fillPolicy: 'BOTH_LEGS_ALL_OR_NONE',
  profitReinvestmentPolicy: 'FULL_TP_NET_PROFIT_TO_OPPOSITE_SIDE',
  entryRule: 'For each 5-minute window, buy exactly 200 UP and 200 DOWN shares in the 60-to-30-second period before it opens; do not enter later than 30 seconds before open. For each side, sweep asks from its current best ask up to $0.02 higher (subject to the $0.99 per-share ceiling), using only visible depth. Both legs must fully fill and pass fee-inclusive cash checks; otherwise neither leg is entered. There is no fixed combined-price cap.',
  takeProfitRule: 'Hold the paired shares until the target window opens, then place a 200-share $0.75 limit-sell order for each side. A paper limit sell fills only against fresh visible bids at or above $0.75, net of the official market fee. After one side fully fills its take-profit, cancel the remaining take-profit on the opposite side and hold the original opposite shares through official resolution. Reinvest the winning leg’s realized net profit after entry and exit fees as a dollar-notional buy on the opposite side, using the existing ask-sweep limits; hold those added shares through resolution.',
  resolutionRule: 'Any shares not sold by the $0.75 limit orders, including profit-funded opposite-side additions, settle against the official Polymarket outcome at the end of the 5-minute window. Partial take-profit fills are recorded; reinvestment happens only after the winning leg fully closes.',
  executionRule: 'Paper-only execution uses fresh order-book asks and bids, exact visible depth, up to $0.02 ask slippage per side, a $0.99 maximum price per share, full-size paired entry, fee-inclusive cash checks, and no assumed fills when the book cannot support them. Profit reinvestment uses the winning leg’s positive realized net P&L as the dollar notional, charges new entry fees separately, requires the full dollar budget to fit visible ask depth, and never spends more than that budget.',
  warning: 'Experimental paper strategy, not a live-order bot or a guarantee of profit. Fees are charged separately and included in ledger P&L; the $0.02 slippage allowance is per side.',
});

module.exports = STRATEGY;
