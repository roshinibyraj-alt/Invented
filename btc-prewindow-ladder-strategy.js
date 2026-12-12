'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const PREWINDOW_MS = 10 * 1000;
const ENTRY_CUTOFF_MS = 1 * 1000;
const SIGNAL_PRICE = 0.55;
const TARGET_SHARES = 300;
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-prestart-055-maker-ladder-v3';
const PREVIOUS_RESET_REQUEST_ID = 'btc5m-prestart-maker-ladder-reset-20261213-v3';
const PREVIOUS_STOP_STRATEGY_ID = 'invented-btc5m-prestart-single-300-sl15-v4';
const PREVIOUS_STOP_RESET_REQUEST_ID = 'btc5m-prestart-single-buy-sl15-20261213-v5';
const LEGACY_RUNGS = Object.freeze([
  Object.freeze({ id: 'rung-049', price: 0.49, shares: 300 }),
  Object.freeze({ id: 'rung-040', price: 0.40, shares: 100 }),
  Object.freeze({ id: 'rung-030', price: 0.30, shares: 100 }),
  Object.freeze({ id: 'rung-025', price: 0.25, shares: 100 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-prestart-single-300-no-stop-v5',
  name: 'BTC 5m · Pre-open single entry',
  version: 5,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'Target market’s final 10 seconds, frozen when its final second begins',
  priceDisplayRule: 'Track and display the target market’s live UP/DOWN best bid/ask quotes and last trades throughout the preceding 5-minute window. Only last trades in the final 10 seconds can select a signal.',
  signalSource: 'Polymarket CLOB last-trade prints on UP and DOWN tokens',
  signalRule: 'Observe the upcoming market’s own UP and DOWN last trades during its final 10 seconds. Freeze the latest valid signal when one second remains: a trade above $0.55 selects the side that crossed last; if neither crossed, select the opposite of the previous valid signal. The CLOB feed must have covered the signal interval.',
  entryRule: 'During the final second before the target market opens, sweep visible asks on the signalled side for up to 300 shares.',
  targetShares: TARGET_SHARES,
  entryLeadMs: ENTRY_CUTOFF_MS,
  buyExecution: 'Paper taker sweep against fresh visible CLOB asks, with variable taker fees. Record actual depth-based fills; no fill is assumed when the ask book is unavailable.',
  fees: 'Variable taker fees use the market’s Polymarket fee rate and exponent; skip entry if the fee schedule is unavailable.',
  exits: 'Hold filled shares through the 5-minute market and settle at official resolution. No stop-loss, take-profit, or signal-based sale is used.',
  warning: 'Paper-only simulation. Public book depth does not guarantee real execution or include queue/latency effects.',
});

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
}

function selectPreWindowSide(trades, previousSide, latestCross = null) {
  if (latestCross && Number(latestCross.price) > SIGNAL_PRICE
    && ['UP', 'DOWN'].includes(latestCross.side)
    && Number.isFinite(Number(latestCross.at))) {
    return {
      side: latestCross.side,
      source: 'THRESHOLD_CROSS',
      threshold: SIGNAL_PRICE,
      crossingAt: Number(latestCross.at),
      crossingPrice: Number(latestCross.price),
      crossingCount: Number(latestCross.crossingCount) || 1,
      previousSide,
    };
  }
  const crossings = (Array.isArray(trades) ? trades : [])
    .filter(trade => Number(trade?.price) > SIGNAL_PRICE
      && ['UP', 'DOWN'].includes(trade?.side)
      && Number.isFinite(Number(trade?.at)))
    .slice()
    .sort((a, b) => Number(a.at) - Number(b.at) || Number(a.sequence || 0) - Number(b.sequence || 0));
  if (crossings.length) {
    const last = crossings[crossings.length - 1];
    return {
      side: last.side,
      source: 'THRESHOLD_CROSS',
      threshold: SIGNAL_PRICE,
      crossingAt: Number(last.at),
      crossingPrice: Number(last.price),
      crossingCount: crossings.length,
      previousSide,
    };
  }
  if (previousSide === 'UP' || previousSide === 'DOWN') {
    return {
      side: oppositeSide(previousSide),
      source: 'OPPOSITE_PREVIOUS',
      threshold: SIGNAL_PRICE,
      crossingAt: null,
      crossingPrice: null,
      crossingCount: 0,
      previousSide,
    };
  }
  return {
    side: null,
    source: 'NO_PRIOR_SIGNAL',
    threshold: SIGNAL_PRICE,
    crossingAt: null,
    crossingPrice: null,
    crossingCount: 0,
    previousSide: null,
  };
}

module.exports = {
  WINDOW_MS,
  PREWINDOW_MS,
  ENTRY_CUTOFF_MS,
  SIGNAL_PRICE,
  TARGET_SHARES,
  PREVIOUS_STRATEGY_ID,
  PREVIOUS_RESET_REQUEST_ID,
  PREVIOUS_STOP_STRATEGY_ID,
  PREVIOUS_STOP_RESET_REQUEST_ID,
  LEGACY_RUNGS,
  STRATEGY,
  oppositeSide,
  selectPreWindowSide,
};
