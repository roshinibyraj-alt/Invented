'use strict';

const STAGES = Object.freeze([
  Object.freeze({ id: 'minute-1', minute: 1, shares: 100, pattern: ['CONTRARY'] }),
  Object.freeze({ id: 'minute-2', minute: 2, shares: 100, pattern: ['CONTRARY', 'CONTRARY'] }),
  Object.freeze({ id: 'minute-3', minute: 3, shares: 300, pattern: ['CONTRARY', 'CONTRARY', 'PREVIOUS'] }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-1m-pattern-weekday-weekend-limit-v2',
  name: 'BTC 5m · Weekday candle pattern / weekend limits',
  version: 2,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: '5m + first three 1m candles',
  signalSource: 'Completed Binance BTCUSDT spot candles',
  signalRule: 'A green previous 5-minute candle selects UP with RED, RED+RED, and RED+RED+GREEN stages. A red previous 5-minute candle selects DOWN with the exact opposite colors. A 1-minute doji inherits the previous effective candle color.',
  schedule: 'Weekday pattern mode runs Monday 10:00 through Friday 15:00 Australia/Brisbane time. Weekend resting-limit mode runs outside that interval.',
  weekdayEntryRule: 'At each matching 1-minute close, buy the signal side with a paper taker sweep: 100 shares at minute one, 100 additional shares at minute two, and 300 additional shares at minute three. No price or model gate.',
  weekendEntryRule: 'At each matching 1-minute close, place a resting $0.40 limit buy on the side opposite the candle-pattern signal, using the same 100/100/300 stage sizes. The order remains open until filled or the 5-minute window ends. If the fresh executable ask is below $0.40, record the observed ask as the fill price.',
  stageShares: [100, 100, 300],
  maxBuysPerWindow: 3,
  maxSharesPerWindow: 500,
  weekendLimitPrice: 0.40,
  buyExecution: 'Weekday entries use a fresh visible ask book, variable market fees, sufficient depth, and available paper cash. Weekend orders reserve the limit notional plus a fee buffer, fill only against fresh visible asks at or below $0.40, and use the observed ask price; immediately marketable fills pay the market taker fee and later resting fills assume no taker fee. Partial fills are supported.',
  exits: 'No take-profit, stop-loss, flip, or recovery entry. Hold filled shares to official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. Resting-limit fills use visible asks and do not model queue position. Candle-color patterns are not evidence of a predictive edge.',
});

function oppositeColor(color) {
  return color === 'GREEN' ? 'RED' : color === 'RED' ? 'GREEN' : null;
}

function patternForPriorColor(previousColor) {
  if (previousColor !== 'GREEN' && previousColor !== 'RED') return null;
  const contrary = oppositeColor(previousColor);
  return {
    previousColor,
    side: previousColor === 'GREEN' ? 'UP' : 'DOWN',
    contraryColor: contrary,
    stages: STAGES.map(stage => ({
      ...stage,
      expectedColors: stage.pattern.map(color => color === 'CONTRARY' ? contrary : previousColor),
    })),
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
  if (!pattern) return { previousColor: null, side: null, minutes, stages: [] };
  const stages = pattern.stages.map(stage => {
    const first = minutes.slice(0, stage.minute);
    const ready = first.length === stage.minute && first.every(candle => candle.status === 'CLOSED');
    const actualColors = ready ? first.map(candle => candle.effectiveColor) : [];
    const matches = ready && actualColors.every((color, index) => color === stage.expectedColors[index]);
    return {
      id: stage.id,
      minute: stage.minute,
      shares: stage.shares,
      expectedColors: stage.expectedColors,
      actualColors,
      ready,
      matches,
    };
  });
  return {
    previousColor,
    side: pattern.side,
    contraryColor: pattern.contraryColor,
    minutes,
    stages,
  };
}

module.exports = { STRATEGY, STAGES, oppositeColor, patternForPriorColor, resolveMinuteColors, evaluateStages };
