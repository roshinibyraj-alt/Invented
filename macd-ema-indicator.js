'use strict';

const ONE_MINUTE_MS = 60_000;
const FAST_PERIOD = 9;
const SLOW_PERIOD = 21;

function emaSeries(values, period) {
  const result = Array(values.length).fill(null);
  if (!Number.isInteger(period) || period < 1 || values.length < period) return result;

  let seed = 0;
  for (let index = 0; index < period; index += 1) {
    const value = Number(values[index]);
    if (!Number.isFinite(value) || value <= 0) return result;
    seed += value;
  }

  let ema = seed / period;
  result[period - 1] = ema;
  const alpha = 2 / (period + 1);
  for (let index = period; index < values.length; index += 1) {
    const value = Number(values[index]);
    if (!Number.isFinite(value) || value <= 0) continue;
    ema = value * alpha + ema * (1 - alpha);
    result[index] = ema;
  }
  return result;
}

function calculateEmaCrossovers(candles, {
  fastPeriod = FAST_PERIOD,
  slowPeriod = SLOW_PERIOD,
} = {}) {
  if (!Number.isInteger(fastPeriod) || !Number.isInteger(slowPeriod)
    || fastPeriod < 1 || slowPeriod <= fastPeriod) {
    throw new Error('EMA periods must be positive integers with the fast period below the slow period.');
  }

  const normalized = (Array.isArray(candles) ? candles : [])
    .filter(candle => candle && candle.status !== 'FORMING'
      && Number.isFinite(Number(candle.start))
      && Number(candle.close) > 0)
    .map(candle => ({ ...candle, start: Number(candle.start), close: Number(candle.close) }))
    .sort((a, b) => a.start - b.start)
    .filter((candle, index, all) => index === 0 || candle.start !== all[index - 1].start);

  const closes = normalized.map(candle => candle.close);
  const fast = emaSeries(closes, fastPeriod);
  const slow = emaSeries(closes, slowPeriod);

  return normalized.map((candle, index) => {
    const previous = index > 0 ? {
      fast: fast[index - 1],
      slow: slow[index - 1],
      candle: normalized[index - 1],
    } : null;
    let signal = null;
    if (previous && previous.fast != null && previous.slow != null
      && fast[index] != null && slow[index] != null
      && candle.start - previous.candle.start === ONE_MINUTE_MS) {
      if (previous.fast <= previous.slow && fast[index] > slow[index]) signal = 'BUY';
      else if (previous.fast >= previous.slow && fast[index] < slow[index]) signal = 'SELL';
    }

    return {
      ...candle,
      emaFast: fast[index],
      emaSlow: slow[index],
      previousEmaFast: previous?.fast ?? null,
      previousEmaSlow: previous?.slow ?? null,
      signal,
      signalSide: signal === 'BUY' ? 'UP' : signal === 'SELL' ? 'DOWN' : null,
      signalAt: signal ? Number(candle.end || candle.start + ONE_MINUTE_MS) : null,
    };
  });
}

module.exports = {
  calculateEmaCrossovers,
  emaSeries,
  FAST_PERIOD,
  SLOW_PERIOD,
  ONE_MINUTE_MS,
};
