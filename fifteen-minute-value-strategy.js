'use strict';

module.exports = Object.freeze({
  id: 'invented-btc15m-candle-bias-5m-value-entry-v1',
  name: 'BTC 5m · 15m candle bias + time-value entries',
  version: 1,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: '15m',
  signalSource: 'Completed Binance BTCUSDT 15-minute spot candle',
  signalRule: 'The latest fully closed 15-minute candle sets the allowed side for each following 5-minute window: green allows UP, red allows DOWN. A doji or stale/missing candle blocks entries.',
  model: 'Estimate 5-minute Chainlink-TWAP settlement probability from BTC spot-to-beat distance, time remaining, recent BTC movement, feed basis, momentum and uncertain mean reversion. Use the conservative probability after the model uncertainty haircut.',
  entryRule: 'Only buy the side selected by the 15-minute candle. Enter when the best ask is strictly below $0.50 OR the conservative model probability exceeds the executable ask plus the Polymarket taker fee. The $0.50 condition is an independent alternate trigger.',
  sharesPerBuy: 100,
  maxBuysPerWindow: 5,
  maxSharesPerWindow: 500,
  minimumSecondsBetweenBuys: 15,
  buyExecution: 'Paper taker sweep of fresh visible asks. Each entry is exactly 100 shares or skipped; market fee metadata, available depth and cash are required.',
  exits: 'No intra-window take-profit, stop-loss or recovery buy. Hold each filled position to the official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. The time-value probability is an uncalibrated estimate, not a proven edge. Binance 15-minute candle color selects direction; Binance/Chainlink settlement modeling only decides whether a selected-side ask is cheap. The below-$0.50 alternate trigger can buy even when the model is not ready.',
});
