'use strict';

const STAGES = Object.freeze([
  Object.freeze({ id: 'minute-1', minute: 1, shares: 200 }),
  Object.freeze({ id: 'minute-2', minute: 2, shares: 200 }),
  Object.freeze({ id: 'minute-3', minute: 3, shares: 200 }),
  Object.freeze({ id: 'minute-4', minute: 4, shares: 200 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-reverse-prior-1m-gated-v7',
  name: 'BTC 5m · reversed prior + 1m entries',
  version: 7,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'previous 5m candle at window open + minutes 2–4 closed 1m candles',
  signalSource: 'Completed Binance BTCUSDT spot candles',
  signalRule: 'At window open, buy 200 shares opposite the previous 5m candle direction. On minutes 2–4, buy UP after a green 1m close or DOWN after a red close; a 1m doji inherits the previous effective color.',
  schedule: 'The same paper strategy runs every day, including weekends.',
  entryRule: 'Minute 1 immediately buys the opposite of the previous 5m direction for 200 shares. On minutes 2–4, green 1m buys UP and red 1m buys DOWN; a doji inherits the previous effective color. Prior-5m sizing remains: green assigns UP 200 and DOWN 100; red assigns DOWN 200 and UP 100. Minutes 2–4 require a best ask at or below $0.50; if higher, wait up to 60 seconds or skip.',
  stageShares: 'Minute 1: 200 shares; minutes 2–4: 200 on the prior 5m matching side, 100 on the other',
  maxBuysPerWindow: 4,
  maxSharesPerWindow: 800,
  buyExecution: 'All entries use fresh visible ask depth, variable market fees, and available paper cash. Minute 1 has no price gate; minutes 2–4 require the selected reversed side best ask at or below $0.50 within 60 seconds of signal.',
  exits: 'No take-profit, stop-loss, flip, or recovery entry. Hold filled shares to official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. Ask-depth fills are estimates and do not guarantee real execution. Candle-color patterns are not evidence of a predictive edge.',
});

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
}

function patternForPriorColor(previousColor) {
  if (previousColor !== 'GREEN' && previousColor !== 'RED') return null;
  const largeShareSide = previousColor === 'GREEN' ? 'UP' : 'DOWN';
  return {
    previousColor,
    largeShareSide,
    smallShareSide: oppositeSide(largeShareSide),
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
    if (stage.minute === 1) {
      return {
        id: stage.id,
        minute: stage.minute,
        shares: 200,
        side: oppositeSide(pattern.largeShareSide),
        expectedColors: ['Opposite previous 5m direction'],
        actualColors: [previousColor],
        ready: true,
        matches: true,
        signalSource: 'REVERSED_PREVIOUS_5M',
      };
    }
    const candle = minutes[stage.minute - 1];
    const effectiveColor = candle?.effectiveColor;
    const ready = candle?.status === 'CLOSED';
    const matches = ready && (effectiveColor === 'GREEN' || effectiveColor === 'RED');
    const side = effectiveColor === 'GREEN' ? 'UP' : effectiveColor === 'RED' ? 'DOWN' : null;
    const shares = !matches ? null : side === pattern.largeShareSide ? 200 : 100;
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
    largeShareSide: pattern.largeShareSide,
    smallShareSide: pattern.smallShareSide,
    minutes,
    stages,
  };
}

module.exports = { STRATEGY, STAGES, oppositeSide, patternForPriorColor, resolveMinuteColors, evaluateStages };
