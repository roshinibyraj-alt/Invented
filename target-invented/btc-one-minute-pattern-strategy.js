'use strict';

const STAGES = Object.freeze([
  Object.freeze({ id: 'minute-1', minute: 1, shares: 200 }),
  Object.freeze({ id: 'minute-2', minute: 2, shares: 200 }),
  Object.freeze({ id: 'minute-3', minute: 3, shares: 200 }),
  Object.freeze({ id: 'minute-4', minute: 4, shares: 200 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-1m-color-sizing-everyday-v4',
  name: 'BTC 5m · 1-minute candle color sizing',
  version: 4,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'previous 5m candle + first four 1m closes',
  signalSource: 'Completed Binance BTCUSDT spot candles',
  signalRule: 'On each of the first four 1-minute closes, buy UP for a green close or DOWN for a red close. A 1-minute doji inherits the previous effective candle color.',
  schedule: 'The same paper strategy runs every day, including weekends.',
  entryRule: 'For each of the first four closed 1-minute candles: if its color matches the previous 5-minute candle, buy 200 shares on the matching UP/DOWN side; otherwise buy 100 shares on the 1-minute candle side. No price or model gate.',
  stageShares: '100 or 200 per candle color',
  maxBuysPerWindow: 4,
  maxSharesPerWindow: 800,
  buyExecution: 'All entries use a fresh visible ask book, variable market fees, available depth, and available paper cash. No day schedule or price cap applies.',
  exits: 'No take-profit, stop-loss, flip, or recovery entry. Hold filled shares to official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. Resting-limit fills use visible asks and do not model queue position. Candle-color patterns are not evidence of a predictive edge.',
});

function oppositeColor(color) {
  return color === 'GREEN' ? 'RED' : color === 'RED' ? 'GREEN' : null;
}

function patternForPriorColor(previousColor) {
  if (previousColor !== 'GREEN' && previousColor !== 'RED') return null;
  return {
    previousColor,
    sameColorSide: previousColor === 'GREEN' ? 'UP' : 'DOWN',
    oppositeColor: oppositeColor(previousColor),
    stages: STAGES.map(stage => ({ ...stage })),
  };
}

function resolveMinuteColors(previousColor, candles) {
  let inheritedColor = previousColor;
  return (candles || []).map(candle => {
    if (!candle || candle.status !== 'CLOSED') {
      return { ...candle, rawColor: candle?.color || null, effectiveColor: null };
    }
    const rawColor = candle.color;
    const effectiveColor = rawColor === 'DOJI' ? inheritedColor : rawColor;
    if (effectiveColor === 'GREEN' || effectiveColor === 'RED') inheritedColor = effectiveColor;
    return { ...candle, rawColor, effectiveColor: effectiveColor || null };
  });
}

function evaluateStages(previousColor, candles) {
  const pattern = patternForPriorColor(previousColor);
  const minutes = resolveMinuteColors(previousColor, candles);
  if (!pattern) return { previousColor: null, minutes, stages: [] };
  const stages = pattern.stages.map(stage => {
    const candle = minutes[stage.minute - 1];
    const effectiveColor = candle?.effectiveColor;
    const ready = candle?.status === 'CLOSED';
    const matches = ready && (effectiveColor === 'GREEN' || effectiveColor === 'RED');
    const side = effectiveColor === 'GREEN' ? 'UP' : effectiveColor === 'RED' ? 'DOWN' : null;
    const shares = !matches ? null : effectiveColor === previousColor ? 200 : 100;
    return {
      id: stage.id,
      minute: stage.minute,
      shares,
      side,
      expectedColors: ['GREEN or RED'],
      actualColors: effectiveColor ? [effectiveColor] : [],
      ready,
      matches,
    };
  });
  return {
    previousColor,
    sameColorSide: pattern.sameColorSide,
    oppositeColor: pattern.oppositeColor,
    minutes,
    stages,
  };
}

module.exports = { STRATEGY, STAGES, oppositeColor, patternForPriorColor, resolveMinuteColors, evaluateStages };
