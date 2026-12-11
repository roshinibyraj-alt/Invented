'use strict';

module.exports = Object.freeze({
  id: 'invented-btc15m-candle-pattern-5m-value-entry-v2',
  name: 'BTC 5m · 15m candle three-window pattern',
  version: 2,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: '15m',
  signalSource: 'Completed Binance BTCUSDT 15-minute spot candle',
  signalRule: 'For the three following 5-minute windows, a green 15-minute candle selects DOWN, UP, UP; a red candle selects UP, DOWN, DOWN. The third window uses 200 shares; the first two use 100. A doji or stale/missing candle blocks entries.',
  model: 'Estimate 5-minute Chainlink-TWAP settlement probability from BTC spot-to-beat distance, time remaining, recent BTC movement, feed basis, momentum and uncertain mean reversion. Use the conservative probability after the model uncertainty haircut.',
  entryRule: 'Only buy the side selected by the 15-minute candle. Enter when the best ask is strictly below $0.50 OR the conservative model probability exceeds the executable ask plus the Polymarket taker fee. The $0.50 condition is an independent alternate trigger.',
  sharesByWindow: [100, 100, 200],
  maxBuysPerWindow: 1,
  maxSharesPerWindow: 200,
  buyExecution: 'At most one paper taker buy per 5-minute window: 100 shares in windows one and two, then 200 shares in window three. Each entry is all-or-none and requires fresh visible asks, fee metadata, depth and cash.',
  exits: 'No intra-window take-profit, stop-loss or recovery buy. Hold each filled position to the official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. The time-value probability is an uncalibrated estimate, not a proven edge. The previous Binance 15-minute candle selects a three-window sequence; Binance/Chainlink settlement modeling only decides whether the selected side is worth buying. The below-$0.50 alternate trigger can buy even when the model is not ready.',
});
