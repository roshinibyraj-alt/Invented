'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const MEASURE_WINDOW_MS = 280 * 1000;
const ENTRY_WINDOW_MS = 20 * 1000;
const ENTRY_POLL_MS = 50;
const FILL_CONFIRM_MS = 250;
const BASELINE_WINDOWS = 20;
const QUIET_PERCENTILE = 0.25;
const NEAR_REFERENCE_USD = 10;
const LEGACY_SIGNAL_PRICE = 0.55;
const PREWINDOW_MS = 10 * 1000;
const ENTRY_CUTOFF_MS = 1 * 1000;
const SIGNAL_PRICE = LEGACY_SIGNAL_PRICE;
const TARGET_SHARES = 300;
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-prestart-055-maker-ladder-v3';
const PREVIOUS_RESET_REQUEST_ID = 'btc5m-prestart-maker-ladder-reset-20261213-v3';
const PREVIOUS_SINGLE_ENTRY_STRATEGY_ID = 'invented-btc5m-prestart-single-300-no-stop-v5';
const PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID = 'btc5m-prestart-single-no-stop-20261213-v6';
const PREVIOUS_STOP_STRATEGY_ID = 'invented-btc5m-prestart-single-300-sl15-v4';
const PREVIOUS_STOP_RESET_REQUEST_ID = 'btc5m-prestart-single-buy-sl15-20261213-v5';
const PREVIOUS_LADDER_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
const PREVIOUS_LADDER_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
const LEGACY_RUNGS = Object.freeze([
  Object.freeze({ id: 'rung-049', price: 0.49, shares: 300 }),
  Object.freeze({ id: 'rung-040', price: 0.40, shares: 100 }),
  Object.freeze({ id: 'rung-030', price: 0.30, shares: 100 }),
  Object.freeze({ id: 'rung-025', price: 0.25, shares: 100 }),
]);
const RUNGS = Object.freeze([
  Object.freeze({ id: 'rung-030', price: 0.30, shares: 200 }),
  Object.freeze({ id: 'rung-020', price: 0.20, shares: 200 }),
  Object.freeze({ id: 'rung-010', price: 0.10, shares: 200 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-buzzer-ladder-v6',
  name: 'BTC 5m · Buzzer Underdog Ladder',
  version: 6,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'Monitor the final 20 seconds of each 5-minute window after a 280-second quiet-market test.',
  priceDisplayRule: 'Compare fresh BTCUSDT spot with the market’s official Chainlink opening reference; label Binance as a proxy and display the gap.',
  signalSource: 'Binance BTCUSDT spot, 1-second price/volume candles, prior 5-minute candle ranges/volumes, and Polymarket CLOB books.',
  signalRule: 'During the final 20 seconds, qualify if the first 280 seconds’ BTC range and volume are each below their 25th-percentile values from the prior 20 completed 5-minute windows, and fresh BTCUSDT spot is within $10 of the official opening reference.',
  entryRule: 'When the condition first qualifies, post UP and DOWN resting limit buys at $0.30, $0.20, and $0.10, 200 shares per rung. If a side is already at $0.10 at activation, all three rungs on that side fill at the observed $0.10 price.',
  targetShares: RUNGS.reduce((sum, rung) => sum + rung.shares, 0),
  entryLeadMs: ENTRY_WINDOW_MS,
  buyExecution: 'Price-touch paper model: when last-traded token price is at/below a rung at activation, fill its full 200 shares at the observed price. For later crossings, require the price to remain at/below the limit for 250 ms. This assumes sufficient size and does not model queue position or book depth.',
  fees: 'Immediately marketable fills pay the market’s variable taker fee. Resting maker fills pay no taker fee; rebates are not assumed.',
  exits: 'Hold filled shares through the 5-minute market and settle at official resolution. No stop-loss, take-profit, or signal-based sale is used.',
  warning: 'Paper-only price-touch simulation. Binance BTCUSDT is a proxy, not the official Chainlink TWAP. Full-size fills are assumed and do not model order-book depth, queue position, or live execution.',
});

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
}

function selectPreWindowSide(trades, previousSide, latestCross = null) {
  if (latestCross && Number(latestCross.price) > LEGACY_SIGNAL_PRICE
    && ['UP', 'DOWN'].includes(latestCross.side)
    && Number.isFinite(Number(latestCross.at))) {
    return {
      side: latestCross.side,
      source: 'THRESHOLD_CROSS',
      threshold: LEGACY_SIGNAL_PRICE,
      crossingAt: Number(latestCross.at),
      crossingPrice: Number(latestCross.price),
      crossingCount: Number(latestCross.crossingCount) || 1,
      previousSide,
    };
  }
  const crossings = (Array.isArray(trades) ? trades : [])
    .filter(trade => Number(trade?.price) > LEGACY_SIGNAL_PRICE
      && ['UP', 'DOWN'].includes(trade?.side)
      && Number.isFinite(Number(trade?.at)))
    .slice()
    .sort((a, b) => Number(a.at) - Number(b.at) || Number(a.sequence || 0) - Number(b.sequence || 0));
  if (crossings.length) {
    const last = crossings[crossings.length - 1];
    return {
      side: last.side,
      source: 'THRESHOLD_CROSS',
      threshold: LEGACY_SIGNAL_PRICE,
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
      threshold: LEGACY_SIGNAL_PRICE,
      crossingAt: null,
      crossingPrice: null,
      crossingCount: 0,
      previousSide,
    };
  }
  return {
    side: null,
    source: 'NO_PRIOR_SIGNAL',
    threshold: LEGACY_SIGNAL_PRICE,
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
  MEASURE_WINDOW_MS,
  ENTRY_WINDOW_MS,
  ENTRY_POLL_MS,
  FILL_CONFIRM_MS,
  BASELINE_WINDOWS,
  QUIET_PERCENTILE,
  NEAR_REFERENCE_USD,
  RUNGS,
  LEGACY_SIGNAL_PRICE,
  PREVIOUS_STRATEGY_ID,
  PREVIOUS_RESET_REQUEST_ID,
  PREVIOUS_SINGLE_ENTRY_STRATEGY_ID,
  PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID,
  PREVIOUS_STOP_STRATEGY_ID,
  PREVIOUS_STOP_RESET_REQUEST_ID,
  PREVIOUS_LADDER_STRATEGY_ID,
  PREVIOUS_LADDER_RESET_REQUEST_ID,
  LEGACY_RUNGS,
  STRATEGY,
  oppositeSide,
  selectPreWindowSide,
};
