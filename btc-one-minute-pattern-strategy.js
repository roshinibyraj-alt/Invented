'use strict';

const STAGES = Object.freeze([
  Object.freeze({ id: 'minute-1', minute: 1, shares: 200 }),
  Object.freeze({ id: 'minute-2', minute: 2, shares: 200 }),
  Object.freeze({ id: 'minute-3', minute: 3, shares: 200 }),
  Object.freeze({ id: 'minute-4', minute: 4, shares: 200 }),
]);

const ENTRY_TRIGGERS = Object.freeze([
  Object.freeze({ id: 'entry-1', atSeconds: 30, shares: 200 }),
  Object.freeze({ id: 'entry-2', atSeconds: 60, shares: 200 }),
  Object.freeze({ id: 'entry-3', atSeconds: 90, shares: 200 }),
]);

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-prior5m-30s-three-entry-recovery-v7',
  name: 'BTC 5m · 30-second entries + recovery',
  version: 8,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'previous closed 5m candle at window open',
  signalSource: 'Completed Binance BTCUSDT spot candles',
  signalRule: 'A green previous 5m candle selects UP; a red previous 5m candle selects DOWN.',
  schedule: 'The same paper strategy runs every day, including weekends.',
  entryRule: 'At 30, 60, and 90 seconds after the window opens, buy 200 shares on the previous 5m candle side when its best ask is strictly below $0.40. At 2:30, force any remaining scheduled buys regardless of price.',
  stageShares: 'Three scheduled entry opportunities, 200 shares each; maximum 600 base shares.',
  maxBuysPerWindow: ENTRY_TRIGGERS.length,
  maxSharesPerWindow: ENTRY_TRIGGERS.reduce((sum, trigger) => sum + trigger.shares, 0),
  maxBaseSharesPerWindow: ENTRY_TRIGGERS.reduce((sum, trigger) => sum + trigger.shares, 0),
  entryPriceThreshold: 0.40,
  recoveryMonitorStartSeconds: 150,
  recoveryTargetProfit: 10,
  timedEntryForceSeconds: 150,
  buyExecution: 'Use fresh visible asks, variable market fees, available depth, and paper cash. At 2:30, force any remaining 200-share base entries without the $0.40 price filter. The separate recovery order uses visible opposite-side ask depth and fees to cover filled base-entry costs plus a $10 net target if it wins.',
  recoveryRule: 'Starting 2 minutes 30 seconds into the window, monitor the selected side’s best bid until close. The first bid strictly below $0.40 triggers one opposite-side taker buy, sized for the filled base-entry costs and fees plus a $10 net target.',
  exits: 'No take-profit or stop-loss. Hold filled shares to official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. Ask-depth fills are estimates and do not guarantee real execution. Recovery sizing may exceed the 600-share base-entry amount.',
});

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
}

function sideForPreviousColor(color) {
  return color === 'GREEN' ? 'UP' : color === 'RED' ? 'DOWN' : null;
}

function recoverySharePlan(book, budget, fees, targetNet) {
  if (!book || !Array.isArray(book.asks) || !(budget > 0)
    || !Number.isFinite(Number(fees?.rate)) || Number(fees.rate) < 0
    || !Number.isFinite(Number(fees?.exponent)) || Number(fees.exponent) < 0
    || !(targetNet > 0)) return { reason: 'INVALID_INPUT' };

  let remainingNet = Number(targetNet) + 0.0001;
  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  const fills = [];
  const asks = book.asks.slice().sort((a, b) => Number(a.price) - Number(b.price));

  for (const level of asks) {
    const price = Number(level.price);
    const available = Number(level.size);
    if (!(price > 0 && price < 1) || !(available > 0)) continue;
    const feePerShare = Number(fees.rate) * Math.pow(price * (1 - price), Number(fees.exponent));
    const netPerShare = 1 - price - feePerShare;
    if (!(netPerShare > 0)) continue;

    const needed = Math.min(available, Math.ceil((remainingNet / netPerShare) * 1e6) / 1e6);
    if (!(needed > 0)) continue;
    const fee = Number((needed * feePerShare).toFixed(8));
    const fillCost = needed * price;
    const netRecovery = needed - fillCost - fee;
    shares += needed;
    cost += fillCost;
    totalFees += fee;
    fills.push({ price, shares: needed, fee });
    remainingNet -= netRecovery;
    if (remainingNet <= 0.000001) break;
  }

  if (remainingNet > 0.000001) return { reason: 'INSUFFICIENT_DEPTH' };
  if (cost + totalFees > budget + 0.000001) return { reason: 'INSUFFICIENT_CASH' };
  return {
    shares,
    cost,
    fees: totalFees,
    fills,
    entryPrice: cost / shares,
    targetNet: Number(targetNet),
  };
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
        side: pattern.largeShareSide,
        expectedColors: ['Previous 5m direction'],
        actualColors: [previousColor],
        ready: true,
        matches: true,
        signalSource: 'PREVIOUS_5M',
      };
    }
    const candle = minutes[stage.minute - 1];
    const effectiveColor = candle?.effectiveColor;
    const ready = candle?.status === 'CLOSED';
    const matches = ready && (effectiveColor === 'GREEN' || effectiveColor === 'RED');
    const side = effectiveColor === 'GREEN' ? 'DOWN' : effectiveColor === 'RED' ? 'UP' : null;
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

module.exports = {
  STRATEGY,
  STAGES,
  ENTRY_TRIGGERS,
  oppositeSide,
  sideForPreviousColor,
  recoverySharePlan,
  patternForPriorColor,
  resolveMinuteColors,
  evaluateStages,
};
