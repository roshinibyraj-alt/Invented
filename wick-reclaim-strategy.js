'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-wick-reclaim-opposite-v2',
  version: 4,
  name: 'BTC 5m · Opposite-side wick entry',
  mode: 'PAPER',
  timeframes: ['5m'],
  source: 'Binance BTCUSDT live trades and 5m candles',
  baseShares: 100,
  maxEntryAsk: 0.50,
  maxEntriesPerWindow: 1,
  maxReversalsPerWindow: 0,
  submissionLatencyMs: 500,
  exits: 'Hold open positions to official market resolution. An opposite wick is informational only and never sells or reverses a position.',
  entryRule: 'Measure wick reclaim setups using the prior three completed 5m candles. Capture the first confirmed signal for the window, then target the opposite outcome side. Keep that signal pending until the opposite-side ask is strictly below $0.50 or the window closes; later signal changes do not replace it.',
  warning: 'Unproven paper-only strategy. Only enter the opposite outcome side at an executable ask strictly below $0.50; fills use fresh visible depth, post-latency prices, cash limits, and the market fee schedule.',
});

function median(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function validCandle(candle) {
  return !!candle
    && Number.isFinite(candle.start)
    && [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)
    && candle.open > 0
    && candle.low > 0
    && candle.low <= Math.min(candle.open, candle.close)
    && candle.high >= Math.max(candle.open, candle.close);
}

function evaluate({ spot, windowStart, now }) {
  const skip = (reason, details = {}) => ({
    ready: false, side: null, reason, at: now, ...details,
  });
  if (!spot || spot.status !== 'CONNECTED' || !Number.isFinite(spot.price)
    || !Number.isFinite(spot.tickAt) || spot.tickAt > now + 1000
    || now - spot.tickAt > 5000) {
    return skip('Waiting for a fresh Binance BTC tick (maximum age 5 seconds).');
  }
  if (spot.historyStatus !== 'READY') {
    return skip('Waiting for three completed Binance 5-minute candles.');
  }
  const current = spot.currentCandle;
  if (!validCandle(current) || current.start !== windowStart) {
    return skip('Waiting for the Binance candle aligned to this Polymarket 5-minute window.');
  }
  const candles = Array.isArray(spot.candles) ? spot.candles.slice(-3) : [];
  if (candles.length !== 3 || candles.some(c => !validCandle(c))) {
    return skip('Three valid completed candles are required for context.');
  }
  if (candles.some((c, index) => index > 0 && c.start - candles[index - 1].start !== WINDOW_MS)
    || candles[2].start + WINDOW_MS !== current.start
    || candles.some(c => c.start + WINDOW_MS > now)) {
    return skip('The completed-candle history is incomplete or not aligned; no signal is inferred.');
  }

  const trueRanges = candles.map((candle, index) => {
    const previousClose = index > 0 ? candles[index - 1].close : candle.open;
    return Math.max(candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose));
  });
  const referenceRange = median(trueRanges);
  if (!(referenceRange > 0)) return skip('The recent BTC range is not usable.');

  const trendMove = candles[2].close - candles[0].close;
  const trendThreshold = referenceRange * 0.25;
  const bias = trendMove > trendThreshold ? 'UP'
    : trendMove < -trendThreshold ? 'DOWN' : 'RANGE';
  const swingLow = Math.min(...candles.map(c => c.low));
  const swingHigh = Math.max(...candles.map(c => c.high));
  const price = spot.price;
  const bodyHigh = Math.max(current.open, current.close);
  const bodyLow = Math.min(current.open, current.close);
  const upWick = Math.max(0, bodyLow - current.low);
  const downWick = Math.max(0, current.high - bodyHigh);
  const upReclaim = Math.max(0, price - current.low);
  const downReclaim = Math.max(0, current.high - price);
  const upSweep = current.low < swingLow;
  const downSweep = current.high > swingHigh;

  function candidate(side) {
    const wick = side === 'UP' ? upWick : downWick;
    const reclaim = side === 'UP' ? upReclaim : downReclaim;
    const swept = side === 'UP' ? upSweep : downSweep;
    const aligned = bias === side;
    const minWick = referenceRange * (aligned ? 0.25 : 0.30);
    const minReclaim = aligned
      ? Math.max(referenceRange * 0.10, wick * 0.20)
      : Math.max(referenceRange * 0.20, wick * 0.35);
    const qualifies = wick >= minWick && reclaim >= minReclaim && (aligned || swept);
    return {
      side, aligned, swept, wick, reclaim, minWick, minReclaim,
      score: wick / minWick + reclaim / minReclaim,
      qualifies,
    };
  }

  const candidates = [candidate('UP'), candidate('DOWN')].filter(item => item.qualifies);
  const metrics = {
    source: 'BINANCE_BTCUSDT',
    spotPrice: price,
    tickAt: spot.tickAt,
    currentCandle: {
      start: current.start, open: current.open, high: current.high, low: current.low,
      close: current.close, color: current.close >= current.open ? 'GREEN' : 'RED',
    },
    priorCandles: candles.map(c => ({ start: c.start, open: c.open, high: c.high, low: c.low, close: c.close })),
    bias, trendMove, referenceRange, swingLow, swingHigh,
    up: { wick: upWick, reclaim: upReclaim, swept: upSweep },
    down: { wick: downWick, reclaim: downReclaim, swept: downSweep },
  };

  if (!candidates.length) {
    return skip('No measured wick has reached its snapback threshold yet.', metrics);
  }
  if (candidates.length > 1 && Math.abs(candidates[0].score - candidates[1].score) < 1e-9) {
    return skip('Both sides produced equally strong wick setups; waiting for an unambiguous signal.', metrics);
  }
  const selected = candidates.sort((a, b) => b.score - a.score)[0];
  const context = selected.aligned ? 'with the recent 5m bias' : 'countertrend after sweeping the recent swing';
  return {
    ready: true,
    side: selected.side,
    at: now,
    signalId: `${windowStart}-${selected.side}-${current.low}-${current.high}`,
    reason: `${selected.side} wick reclaim ${context}: wick $${selected.wick.toFixed(2)}, snapback $${selected.reclaim.toFixed(2)}.`,
    setup: {
      aligned: selected.aligned, swept: selected.swept,
      wick: selected.wick, reclaim: selected.reclaim,
      minWick: selected.minWick, minReclaim: selected.minReclaim,
      referenceRange, bias,
    },
    ...metrics,
  };
}

module.exports = { STRATEGY, WINDOW_MS, median, validCandle, evaluate };
