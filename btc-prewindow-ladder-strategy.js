'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const PREWINDOW_MS = 10 * 1000;
const SIGNAL_PRICE = 0.55;
const RUNGS = Object.freeze([
  Object.freeze({ id: 'rung-049', price: 0.49, shares: 300 }),
  Object.freeze({ id: 'rung-040', price: 0.40, shares: 100 }),
  Object.freeze({ id: 'rung-030', price: 0.30, shares: 100 }),
  Object.freeze({ id: 'rung-025', price: 0.25, shares: 100 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-prestart-055-maker-ladder-v3',
  name: 'BTC 5m · Same-market pre-start signal / maker ladder',
  version: 3,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'Final 10 seconds before the target 5-minute market starts',
  priceDisplayRule: 'Track and display the target market’s live UP/DOWN best bid/ask quotes and last trades throughout the preceding 5-minute window. Only last trades in the final 10 seconds can select a signal.',
  signalSource: 'Polymarket CLOB last-trade prints on UP and DOWN tokens',
  signalRule: 'Monitor the upcoming market’s own UP and DOWN last-trade prices during the 10 seconds before that market starts. If either side trades above $0.55, select the side that crossed last. If neither crosses, select the opposite of the previous valid pre-window signal. An incomplete feed interval produces no signal.',
  entryRule: 'At the start of that same 5-minute market, place post-only buys on the selected side: 300 shares at $0.49 and 100 shares each at $0.40, $0.30, and $0.25.',
  orderPrices: [0.49, 0.40, 0.30, 0.25],
  orderShares: [300, 100, 100, 100],
  buyExecution: 'Paper maker simulation: a rung fills only from subsequent seller-initiated CLOB trade volume after estimated visible queue ahead is cleared. Partial fills are allowed and recorded at the exact limit price. A limit that would cross the current ask is rejected as post-only.',
  fees: 'Zero maker fees; no maker rebate is assumed.',
  orderExpiry: 'Unfilled order remainder expires at the end of its own 5-minute window.',
  exits: 'Filled shares are held through official Polymarket market resolution. No take-profit, stop-loss, or signal-based sale.',
  warning: 'Paper-only simulation. Public market data cannot reveal exact queue position or guarantee that a real order would fill.',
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
  SIGNAL_PRICE,
  RUNGS,
  STRATEGY,
  oppositeSide,
  selectPreWindowSide,
};
