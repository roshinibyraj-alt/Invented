'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PAIRED_HTML = fs.readFileSync(path.join(__dirname, 'public', 'opposite-cheap-side-15m-dashboard.html'));
function hasValidBearerToken(req, expectedToken) {
  const header = req.headers.authorization || '';
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!expectedToken || !match) return false;
  const supplied = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function compactEquityCurve(points, maxPoints = 400) {
  const valid = (Array.isArray(points) ? points : [])
    .filter(point => point && Number.isFinite(Number(point.at))
      && (point.equity == null || Number.isFinite(Number(point.equity)))
      && (point.settledBalance == null || Number.isFinite(Number(point.settledBalance))))
    .map(point => ({
      at: Number(point.at),
      equity: point.equity == null ? null : Number(point.equity),
      settledBalance: point.settledBalance == null ? null : Number(point.settledBalance),
    }))
    .filter((point, index, normalized) => point.equity !== null
      || index === 0 || normalized[index - 1].equity !== null
      || point.settledBalance !== normalized[index - 1].settledBalance);
  if (valid.length <= maxPoints) return valid;

  const gapIndices = valid.map((point, index) => point.equity === null ? index : -1).filter(index => index >= 0);
  const gapBudget = Math.min(gapIndices.length, Math.floor(maxPoints / 2));
  const selected = new Set();
  if (gapBudget === gapIndices.length) {
    gapIndices.forEach(index => selected.add(index));
  } else if (gapBudget > 0) {
    for (let index = 0; index < gapBudget; index += 1) {
      selected.add(gapIndices[Math.round(index * (gapIndices.length - 1) / (gapBudget - 1))]);
    }
  }

  const settledChangeIndices = valid.map((point, index) => index > 0
    && point.settledBalance !== valid[index - 1].settledBalance ? index : -1)
    .filter(index => index >= 0);
  const settledChangeBudget = Math.min(settledChangeIndices.length, Math.floor(maxPoints / 4));
  if (settledChangeBudget === settledChangeIndices.length) {
    settledChangeIndices.forEach(index => selected.add(index));
  } else if (settledChangeBudget > 0) {
    for (let index = 0; index < settledChangeBudget; index += 1) {
      selected.add(settledChangeIndices[
        Math.round(index * (settledChangeIndices.length - 1) / (settledChangeBudget - 1))
      ]);
    }
  }

  const numericIndices = valid.map((point, index) => point.equity === null ? -1 : index)
    .filter(index => index >= 0);
  const numericBudget = Math.max(2, maxPoints - selected.size);
  if (numericIndices.length <= numericBudget) {
    numericIndices.forEach(index => selected.add(index));
  } else {
    selected.add(numericIndices[0]);
    selected.add(numericIndices[numericIndices.length - 1]);
    const bucketCount = Math.max(1, Math.floor((numericBudget - 2) / 2));
    const bucketSize = numericIndices.length / bucketCount;
    for (let bucket = 0; bucket < bucketCount; bucket += 1) {
      const start = Math.floor(bucket * bucketSize);
      const end = Math.max(start + 1, Math.min(numericIndices.length, Math.floor((bucket + 1) * bucketSize)));
      let minimumIndex = numericIndices[start];
      let maximumIndex = minimumIndex;
      for (let offset = start + 1; offset < end; offset += 1) {
        const index = numericIndices[offset];
        if (valid[index].equity < valid[minimumIndex].equity) minimumIndex = index;
        if (valid[index].equity > valid[maximumIndex].equity) maximumIndex = index;
      }
      selected.add(minimumIndex);
      selected.add(maximumIndex);
    }
  }
  selected.add(0);
  selected.add(valid.length - 1);
  return [...selected].sort((left, right) => left - right).slice(0, maxPoints).map(index => valid[index]);
}

function pick(source, fields) {
  const selected = {};
  if (!source || typeof source !== 'object') return selected;
  for (const field of fields) {
    if (source[field] !== undefined) selected[field] = source[field];
  }
  return selected;
}

function compactDashboardState(state) {
  const timeframe = state.strategy?.timeframes?.[0]
    || Object.keys(state.accounts || {})[0]
    || '5m';
  const sourceAccount = state.accounts?.[timeframe] || state.account || {};
  const compactAccount = {
    ...pick(sourceAccount, [
      'initialCapital', 'cash', 'settledBalance', 'realizedPnl', 'equity',
      'knownPositionValue', 'valuationComplete', 'unrealizedPnl', 'fees',
      'wins', 'losses', 'totalClosed', 'provisionalLossCount', 'provisionalLossPnl',
      'reservedCash', 'availableCash',
      'activeOrders', 'entryWinRates', 'recovery',
    ]),
    positions: (sourceAccount.positions || []).map(position => pick(position, [
      'id', 'side', 'signalSide', 'entrySide', 'signalAsk', 'entryAsk', 'triggerPrice', 'rungId', 'dipLevel', 'dipLevelShares', 'orderId',
      'timeframe', 'marketId', 'marketSlug', 'title', 'tokenId',
      'shares', 'initialShares', 'requestedShares', 'entryPrice', 'entryMaxPrice', 'cost', 'totalCost', 'grossCost',
      'entryFees', 'exitFees', 'unrealizedPnl', 'mark',
      'entryNumberInWindow', 'entryModel', 'dipThreshold', 'remainingShares',
       'triggerSlotIndex', 'signalSlotStartedAt', 'signalSlotExpiresAt',
       'isPartialFill', 'unfilledShares',
      'soldShares', 'stopLossBid', 'stopLossActive', 'stopLossState',
      'stopLossTriggeredAt', 'stopLossTriggerBid', 'stopLossLastBookAt',
      'exitReason', 'exitPrice', 'pnl', 'proceeds', 'payout', 'exitFills',
      'minimumProfitableBid', 'takeProfitOrderActive', 'takeProfitPending', 'takeProfitPrice',
      'provisionalLossRecorded', 'provisionalPayout', 'provisionalPnl', 'provisionalLossAt',
      'provisionalUnpaidShares', 'provisionalLossReason',
      'provisionalSettlementAdjustment', 'provisionalFinalPayout', 'provisionalReconciledAt',
      'provisionalReconciliationSource',
      'bestBidForExit', 'lastObservedBid', 'lastObservedBidAt', 'peakBid', 'peakBidAt',
      'lastTradePrice', 'lastTradeAt', 'peakTradePrice', 'peakTradeAt',
      'takeProfitTriggerPrice', 'takeProfitTriggerSource', 'takeProfitTriggeredAt',
      'status', 'windowStart', 'exitPrice', 'exitReason',
      'stopLossBid', 'stopLossActive', 'stopLossState', 'stopLossTriggeredAt', 'stopLossTriggerBid',
      'openedAt', 'closedAt', 'signalAt', 'signalCandle', 'exitSignal', 'exitFills',
      'entryModel', 'entryReason', 'fees',
      'windowEnd', 'signalAt', 'signalPrice', 'buyAsk', 'signalMinimumPrice', 'slotIndex', 'slotSecond', 'fills',
      'entryIndex', 'martingaleIndex',
      'baseShares', 'sizingVersion', 'recoveryMode', 'signalPrice',
      'signalMinute', 'signalStage', 'signalSide', 'isRecovery', 'recoveryTargetProfit', 'entryReason',
       'signalProbability', 'signalConfidence', 'signalThreshold', 'signalTriggerMidpoint', 'targetLevel',
      'modelTargetReached', 'modelTargetReachedAt', 'signalReason',
       'entryProbability', 'conservativeProbability', 'expectedEdge', 'stakePercent', 'riskBudget',
        'strategyId', 'entryModel', 'exitReason', 'exitFees', 'proceeds', 'payout', 'sales',
         'peakBid', 'trailingActive', 'legacyExitPolicy',
          'stopLossBid', 'stopLossActive', 'stopLossCooldownRemainingMs',
          'takeProfitActivationBid', 'activeStopBid', 'trailingStopBid',
         'bestBidForExit', 'stopDistance', 'takeProfitDistance', 'trailingDistance',
          'trailingEligibleAt', 'trailingCooldownRemainingMs', 'trailingCooldownActive',
          'secondsToCutoff',
       'entryModel', 'modelReview', 'entryReason', 'grossCost', 'entryFees', 'fees', 'totalCost',
        'triggerId', 'triggerThreshold', 'maxSweepAsk', 'triggerBudgetUsd', 'priceToBeat',
         'entryIndex', 'martingaleIndex',
        'momentumUsdPerSecond', 'projectedSecondsToBeat', 'beatBufferUsd',
        'adjustedBeatPrice', 'momentumLookbackSeconds', 'bufferLookbackSeconds',
         'estimatedWinProbability', 'conservativeWinProbability', 'minimumWinProbability',
         'momentumDriftUsd', 'probabilityStdDevUsd', 'probabilityModel',
    ])),
    history: (sourceAccount.history || []).slice(0, 12).map(trade => pick(trade, [
      'id', 'side', 'signalSide', 'entrySide', 'signalAsk', 'entryAsk', 'triggerPrice', 'rungId', 'dipLevel', 'dipLevelShares', 'status',
      'timeframe', 'marketId', 'marketSlug', 'title', 'tokenId',
       'entryNumberInWindow', 'entryModel', 'dipThreshold', 'remainingShares',
       'soldShares', 'stopLossBid', 'stopLossState', 'stopLossTriggeredAt',
        'triggerSlotIndex', 'signalSlotStartedAt', 'signalSlotExpiresAt',
        'isPartialFill', 'unfilledShares',
       'stopLossTriggerBid', 'exitReason', 'exitPrice', 'exitFills',
       'pnl', 'initialShares', 'shares',
       'stopLossBid', 'stopLossActive', 'stopLossState', 'stopLossTriggeredAt', 'stopLossTriggerBid',
      'cost', 'totalCost', 'grossCost', 'entryFees', 'exitFees', 'fees', 'proceeds', 'payout',
      'entryPrice', 'entryMaxPrice', 'exitPrice', 'winner', 'closedAt', 'exitReason', 'signalMinute', 'signalStage', 'isRecovery',
      'openedAt', 'signalAt', 'signalCandle', 'exitSignal', 'exitFills', 'entryModel', 'entryReason',
      'provisionalLossRecorded', 'provisionalPayout', 'provisionalPnl', 'provisionalLossAt',
      'provisionalSettlementAdjustment', 'provisionalFinalPayout', 'provisionalReconciledAt',
      'provisionalReconciliationSource',
      'peakBid', 'peakBidAt', 'peakTradePrice', 'peakTradeAt',
      'takeProfitTriggerPrice', 'takeProfitTriggerSource', 'takeProfitTriggeredAt',
      'windowStart', 'signalAt', 'signalPrice', 'signalMinimumPrice', 'slotIndex', 'slotSecond', 'fills',
      'signalProbability', 'signalThreshold', 'signalTriggerMidpoint', 'targetLevel',
      'modelTargetReached', 'modelTargetReachedAt', 'settlementWinner',
       'entryProbability', 'conservativeProbability', 'expectedEdge', 'stakePercent', 'riskBudget',
      'entryModel', 'modelReview', 'grossCost', 'entryFees', 'fees', 'totalCost',
       'triggerId', 'triggerThreshold', 'maxSweepAsk', 'triggerBudgetUsd', 'priceToBeat',
       'momentumUsdPerSecond', 'projectedSecondsToBeat', 'beatBufferUsd',
       'adjustedBeatPrice', 'momentumLookbackSeconds', 'bufferLookbackSeconds',
        'estimatedWinProbability', 'conservativeWinProbability', 'minimumWinProbability',
        'momentumDriftUsd', 'probabilityStdDevUsd', 'probabilityModel',
    ])),
    equityCurve: compactEquityCurve(sourceAccount.equityCurve),
  };

  const sourceWindow = state.currentWindow || {};
  const sourceBuzzer = sourceWindow.buzzer || {};
  const compactBuzzer = {
    ...pick(sourceBuzzer, [
      'status', 'reason', 'activatedAt', 'entryWindowStart',
      'triggerPriceMin', 'triggerPriceMax',
    ]),
    trigger: pick(sourceBuzzer.trigger, ['side', 'price', 'at', 'source']),
  };
  const compactQuotes = {};
  for (const side of ['UP', 'DOWN']) {
    const quote = sourceWindow.quotes?.[side];
    if (!quote) continue;
    compactQuotes[side] = {
      ...pick(quote, ['bestBid', 'bestAsk', 'updatedAt', 'exchangeAt']),
      lastTrade: pick(quote.lastTrade, ['price', 'at']),
    };
  }
  const compactOrders = (sourceWindow.marketOrders || sourceWindow.orders || sourceWindow.restingOrders || [])
    .map(order => pick(order, [
    'id', 'type', 'timeInForce', 'side', 'signalSide', 'rungId', 'triggerPrice',
    'triggerSidePrice', 'marketPrice', 'status', 'requestedShares', 'filledShares',
    'remainingShares', 'limitPrice', 'averageFillPrice', 'fees', 'reservedCash',
    'placedAt', 'completedAt', 'filledAt', 'cancelledAt', 'cancelReason',
    'fills', 'reason',
  ]));
  const compactRestingOrders = (sourceWindow.restingOrders || []).map(order => pick(order, [
    'id', 'type', 'side', 'signalSide', 'minute', 'stageId', 'rungId',
    'triggerPrice', 'status', 'requestedShares', 'filledShares',
    'remainingShares', 'limitPrice', 'averageFillPrice', 'fees',
    'reservedCash', 'placedAt', 'filledAt', 'cancelledAt',
    'cancelReason', 'reason', 'fills',
  ]));
  const compactActiveOrders = (sourceWindow.activeOrders || []).map(order => pick(order, [
    'id', 'side', 'signalSide', 'minute', 'status', 'requestedShares',
    'filledShares', 'remainingShares', 'limitPrice', 'averageFillPrice',
    'reservedCash',
  ]));

  return {
    now: state.now,
    mode: state.mode,
    recovery: state.recovery || null,
    strategy: pick(state.strategy, [
      'id', 'name', 'warning', 'schedule', 'entryRule', 'stageShares', 'recoveryRule',
      'entryPriceThreshold', 'recoveryMonitorStartSeconds', 'recoveryTargetProfit',
      'maxBuysPerWindow', 'maxSharesPerWindow', 'maxBaseSharesPerWindow',
      'source', 'liveTradingEnabled', 'sizing', 'execution', 'exitRule', 'config',
      'startingCapital', 'decisionWindowSecondsRemaining', 'minimumConservativeEdge',
      'maxStakePerWindowPct', 'maxOpenExposurePct', 'kellyFraction',
      'trainingSamplesPerWindow',
        'evaluationMode', 'maxEntriesPerWindow', 'riskBudgetPercent',
        'modelUncertaintyHaircut', 'minimumNetEdge', 'entryRule',
      'sizing', 'maxStakePerEntryPct', 'maxStakePerWindowPct', 'kellyFraction',
      'rearmNetEdge', 'sideReentryCooldownMs',
      'minimumEntryPrice', 'stopLossMove', 'takeProfitPrice', 'windowCutoffSeconds',
      'sharesPerTrigger',
      'entryDelaySeconds', 'triggerPriceMin', 'triggerPriceMaxExclusive',
      'firstEntryShares', 'recoveryBaseShares', 'normalSizingLadder', 'recoverySizingLadder',
      'sideMapping', 'priceBandAppliesTo', 'recoveryProfitTargetUsd', 'recoveryRule',
      'maxEntriesPerWindow', 'stopLossEntries', 'stopLossBid',
      'takeProfitPrice', 'takeProfitCreditPerShare', 'expiryFallbackPayoutPerShare',
      'takeProfitTriggerSources', 'reconcileAtOfficialSettlement', 'continueWhileSettlementPending',
      'allowOverlappingPositions', 'sellOnlyAtNonLoss',
      'triggerBudgetUsd', 'minTriggerAsk', 'maxSweepAsk',
      'minimumWinProbability',
      'fastEmaPeriod', 'slowEmaPeriod', 'candleInterval', 'targetShares',
      'initialEntryMaxPrice', 'entryMaxPrice', 'signalTriggerMaxAsk', 'entryPriceCap',
      'exitAfterFilledCrossover', 'stopLossBid', 'stopLossRule',
      'entryBehavior', 'entryDelaySeconds', 'signalFreshnessMs', 'emaInitialization',
      'entryWindowStartsAfterSecondsElapsed', 'entryThresholds', 'version',
      'windowDurationMs', 'dipLevels', 'entryMinAsk', 'entryMaxAsk',
      'dipThreshold',
       'sharesPerEntry', 'maxEntriesPerSide', 'maxEntriesPerWindow',
      'stopLossBestBid',
      'baseSharesPerEntry', 'winningSharesPerEntry', 'activationRule',
      'signalSource', 'orderType', 'entryIntervalSeconds', 'entrySlotsPerWindow',
      'maxFilledEntriesPerWindow', 'paperOnly',
    ]),
    activation: state.activation ? pick(state.activation, [
      'mode', 'activeSharesPerEntry', 'modeSinceAt', 'modeReason',
      'lastWindowMode', 'lastWindowStart', 'lastWindowPnl',
      'lastTransitionAt', 'lastTransitionReason',
      'shadowOpenPositions', 'shadowClosedPositions', 'nextEntryShares',
    ]) : null,
    feed: state.feed || null,
    model: pick(state.model, [
      'status', 'direction', 'btcStartPrice', 'btcPrice', 'btcMovePct',
      'recentMovePct', 'trendMovePct', 'bbPosition', 'rangePosition',
      'pathR2', 'tickSamples', 'oddsSamples', 'source',
      'type', 'threshold', 'entryMidpointTrigger', 'targetMidpoint',
      'targetMeaning', 'sampleMarkets', 'entrySnapshots', 'featureCount',
      'validation', 'limitations', 'upProbability', 'downProbability',
      'sideScores', 'streamStatus', 'lastError',
      'up', 'down', 'rawUp', 'rawDown', 'fittedUp', 'lowerUp', 'lowerDown',
      'learnerConfidence', 'learnerSamples', 'learnerStatus', 'training',
       'learnerState', 'reason', 'spot', 'beatPrice', 'distanceUsd',
       'confidence', 'sideProbability', 'upScore', 'downScore',
        'conservativeUpProbability', 'conservativeDownProbability',
        'conservativeSideProbability', 'minimumWinProbability', 'momentumDriftUsd',
        'momentumForecastSeconds', 'forecastStdDevUsd', 'forecastDistanceFromBeatUsd',
      'secondsRemaining', 'uncertaintyMargin', 'expectedRemainingMoveUsd',
      'momentumUsdPerSecond', 'sigmaPerRootSecond', 'basisUncertaintyUsd',
      'candidateUp', 'candidateDown', 'candidateConfidence', 'learningGuard',
      'candidateBrierScore', 'comparisonRawBrierScore',
       'priceSource', 'settlementBasis',
    ]),
    indicator: state.indicator ? {
      ...pick(state.indicator, [
        'source', 'interval', 'status', 'historyStatus', 'streamStatus',
        'historyCandles', 'historyUpdatedAt', 'lastCandleAt',
        'fastPeriod', 'slowPeriod', 'fastLabel', 'slowLabel',
        'emaFast', 'emaSlow', 'bias', 'tickAgeMs', 'error',
        'currentCandle', 'latestSignal',
      ]),
      candles: (state.indicator.candles || []).slice(-120).map(candle => pick(candle, [
        'start', 'end', 'open', 'high', 'low', 'close', 'volume',
        'emaFast', 'emaSlow', 'signal', 'signalSide', 'signalAt',
      ])),
      signals: (state.indicator.signals || []).slice(-30).map(signal => pick(signal, [
        'at', 'candleStart', 'signal', 'side', 'emaFast', 'emaSlow',
      ])),
    } : null,
    status: state.status,
    lastError: state.lastError || null,
    historyResetRequestId: state.historyResetRequestId || null,
    strategyMigration: state.strategyMigration || null,
    ledgerReset: state.ledgerReset || null,
    accounts: { [timeframe]: compactAccount },
    currentWindow: {
      title: sourceWindow.title,
      marketId: sourceWindow.marketId,
      slug: sourceWindow.slug,
      secondsElapsed: sourceWindow.secondsElapsed,
      secondsRemaining: sourceWindow.secondsRemaining,
      entryDelaySeconds: sourceWindow.entryDelaySeconds,
      entryDelayRemainingSeconds: sourceWindow.entryDelayRemainingSeconds,
      entryIntervalSeconds: sourceWindow.entryIntervalSeconds,
      entrySlotsPerWindow: sourceWindow.entrySlotsPerWindow,
      maxFilledEntries: sourceWindow.maxFilledEntries,
      entryCapReached: sourceWindow.entryCapReached,
      executionMode: sourceWindow.executionMode,
      sharesPerEntry: sourceWindow.sharesPerEntry,
      shadowEntriesOpened: sourceWindow.shadowEntriesOpened,
      activeEntrySlotIndex: sourceWindow.activeEntrySlotIndex,
      lastEntrySlotIndex: sourceWindow.lastEntrySlotIndex,
      entriesAllowed: sourceWindow.entriesAllowed,
      entriesRemaining: sourceWindow.entriesRemaining,
      entryPriceCap: sourceWindow.entryPriceCap,
      triggerPriceMin: sourceWindow.triggerPriceMin,
      triggerPriceMaxExclusive: sourceWindow.triggerPriceMaxExclusive,
      entriesOpened: sourceWindow.entriesOpened,
      exitsClosed: sourceWindow.exitsClosed,
      pendingSignals: sourceWindow.pendingSignals,
      windowOpenBiasProcessed: sourceWindow.windowOpenBiasProcessed,
      openBiasStatus: sourceWindow.openBiasStatus,
      marketAcceptingOrders: sourceWindow.marketAcceptingOrders,
      lockedSide: sourceWindow.lockedSide,
      levels: sourceWindow.levels,
      sides: sourceWindow.sides,
      decision: sourceWindow.decision,
      lastSignal: sourceWindow.lastSignal ? {
        id: sourceWindow.lastSignal.id,
        side: sourceWindow.lastSignal.side,
        entryType: sourceWindow.lastSignal.entryType,
        audit: pick(sourceWindow.lastSignal.audit, [
          'source', 'interval', 'candleStart', 'candleEnd', 'candleCloseAt',
          'feedReceivedAt', 'fastPeriod', 'slowPeriod', 'emaFast', 'emaSlow',
          'previousEmaFast', 'previousEmaSlow', 'signal', 'side', 'detectedAt',
          'trigger', 'biasAtOpen', 'windowStart', 'candle',
          'signalTriggerMaxAsk', 'triggerAsk', 'triggerSide', 'entrySide',
        ]),
        outcome: pick(sourceWindow.lastSignal.outcome, [
          'status', 'reason', 'at', 'signalAt', 'side',
          'signalSide', 'signalAsk', 'entrySide', 'entryPriceCap',
          'positionId', 'shares', 'averageEntryPrice', 'fees',
        ]),
      } : null,
      signalEvents: (sourceWindow.signalEvents || []).slice(-20).map(event => ({
        id: event.id,
        side: event.side,
        entryType: event.entryType,
        audit: pick(event.audit, [
          'source', 'interval', 'candleStart', 'candleEnd', 'candleCloseAt',
          'feedReceivedAt', 'fastPeriod', 'slowPeriod', 'emaFast', 'emaSlow',
          'previousEmaFast', 'previousEmaSlow', 'signal', 'side', 'detectedAt',
          'trigger', 'biasAtOpen', 'windowStart', 'candle',
          'signalTriggerMaxAsk', 'triggerAsk', 'triggerSide', 'entrySide',
        ]),
        outcome: pick(event.outcome, [
          'status', 'reason', 'at', 'signalAt', 'side',
          'signalSide', 'signalAsk', 'entrySide', 'entryPriceCap',
          'positionId', 'shares', 'averageEntryPrice', 'fees',
        ]),
      })),
      maxEntriesPerWindow: sourceWindow.maxEntriesPerWindow,
      entriesTaken: sourceWindow.entriesTaken,
      baseShares: sourceWindow.baseShares,
      recoveryMode: sourceWindow.recoveryMode,
      recoveryRemainingUsd: sourceWindow.recoveryRemainingUsd,
      nextEntryShares: sourceWindow.nextEntryShares,
      requiredSide: sourceWindow.requiredSide,
      requiredSignalSide: sourceWindow.requiredSignalSide,
      sideMapping: sourceWindow.sideMapping,
      priceBandAppliesTo: sourceWindow.priceBandAppliesTo,
      martingaleEntries: sourceWindow.martingaleEntries,
      windowCutoffSeconds: sourceWindow.windowCutoffSeconds,
      windowCutoffReached: sourceWindow.windowCutoffReached,
      start: sourceWindow.start,
      end: sourceWindow.end,
      strategyActiveForWindow: sourceWindow.strategyActiveForWindow,
      tradingMode: sourceWindow.tradingMode,
      previousCandleColor: sourceWindow.previousCandleColor,
      largeShareSide: sourceWindow.largeShareSide,
      smallShareSide: sourceWindow.smallShareSide,
      signalSide: sourceWindow.signalSide,
      sideScores: sourceWindow.sideScores,
      btc: sourceWindow.btc,
      initialAsks: sourceWindow.initialAsks,
      previousCandle: sourceWindow.previousCandle,
      directionReason: sourceWindow.directionReason,
      entries: (sourceWindow.entries || []).map(entry => pick(entry, [
        'positionId', 'side', 'shares', 'ask', 'openedAt', 'stage', 'kind', 'reason',
        'probability', 'targetReachedAt', 'entrySecond',
        'entryIndex', 'stopLossBid',
      ])),
       signalSides: sourceWindow.signalSides,
       signals: sourceWindow.signals,
       selectedSide: sourceWindow.selectedSide,
       signalFinalized: sourceWindow.signalFinalized,
       openingLows: sourceWindow.openingLows,
        evaluationMode: sourceWindow.evaluationMode,
       maximumEntriesPerWindow: sourceWindow.maximumEntriesPerWindow,
        maxTriggerFiresPerSidePerWindow: sourceWindow.maxTriggerFiresPerSidePerWindow,
        triggerCount: sourceWindow.triggerCount,
        triggerSlotsRemaining: sourceWindow.triggerSlotsRemaining,
        triggerCooldownMs: sourceWindow.triggerCooldownMs,
        lastTriggerAt: sourceWindow.lastTriggerAt,
      entryBudgetUsd: sourceWindow.entryBudgetUsd,
       minTriggerAsk: sourceWindow.minTriggerAsk,
      activeEntryThreshold: sourceWindow.activeEntryThreshold,
      maxSweepAsk: sourceWindow.maxSweepAsk,
      priceToBeat: sourceWindow.priceToBeat,
      priceToBeatSource: sourceWindow.priceToBeatSource,
      priceToBeatError: sourceWindow.priceToBeatError,
      momentumProjection: sourceWindow.momentumProjection,
      triggerStates: sourceWindow.triggerStates,
       edgeBySide: sourceWindow.edgeBySide,
       edgeBySideUpdatedAt: sourceWindow.edgeBySideUpdatedAt,
       edgeSnapshot: sourceWindow.edgeSnapshot ? {
         at: sourceWindow.edgeSnapshot.at,
         edgeBySide: sourceWindow.edgeSnapshot.edgeBySide,
         indicator: pick(sourceWindow.edgeSnapshot.indicator, [
           'status', 'at', 'reason', 'conservativeUpProbability',
           'conservativeDownProbability', 'momentumProjection',
         ]),
       } : null,
       cooldownBySide: sourceWindow.cooldownBySide,
       sideReentryCooldownMs: sourceWindow.sideReentryCooldownMs,
       windowBudgetUsd: sourceWindow.windowBudgetUsd,
       windowSpentUsd: sourceWindow.windowSpentUsd,
       minimumNetEdge: sourceWindow.minimumNetEdge,
       rearmNetEdge: sourceWindow.rearmNetEdge,
       kellyFraction: sourceWindow.kellyFraction,
       maxStakePerEntryPct: sourceWindow.maxStakePerEntryPct,
       maxStakePerWindowPct: sourceWindow.maxStakePerWindowPct,
       exitPolicy: sourceWindow.exitPolicy,
        nextStakeUsd: sourceWindow.nextStakeUsd,
        nextEntryShares: sourceWindow.nextEntryShares,
       indicator: pick(sourceWindow.indicator, [
         'status', 'at', 'reason', 'side', 'candidateSide', 'confidence',
         'upScore', 'downScore', 'scoreGap', 'upProbability', 'downProbability',
          'sideProbability', 'conservativeUpProbability', 'conservativeDownProbability',
          'conservativeSideProbability', 'minimumWinProbability', 'momentumDriftUsd',
          'forecastStdDevUsd', 'forecastDistanceFromBeatUsd', 'probabilityDelta',
          'probabilityAccelerationReady',
         'spot', 'windowOpen', 'distanceUsd', 'secondsRemaining', 'tickAgeMs',
          'atrUsd', 'volatilityPerMinuteUsd',
         'ema9', 'ema21', 'rsi', 'volumeImbalance', 'breakout', 'historyCandles',
         'priceSource', 'warning', 'components', 'bestAsk', 'conservativeProbability',
          'expectedEdge', 'momentumProjection',
       ]),
       currentSlotIndex: sourceWindow.currentSlotIndex,
       slotAttempts: sourceWindow.slotAttempts,
       buysBySide: sourceWindow.buysBySide,
      entryAttempts: sourceWindow.entryAttempts,
      recoveryAttempt: sourceWindow.recoveryAttempt,
      minuteCandles: sourceWindow.minuteCandles,
      stages: sourceWindow.stages,
      side: sourceWindow.side,
      entryCount: sourceWindow.entryCount,
      sharesEntered: sourceWindow.sharesEntered,
      baseSharesEntered: sourceWindow.baseSharesEntered,
      totalSharesEntered: sourceWindow.totalSharesEntered,
      nextEntry: sourceWindow.nextEntry,
      nextStage: sourceWindow.nextStage,
      reservedCash: sourceWindow.reservedCash,
      marketOrders: compactOrders,
      orders: compactOrders,
      restingOrders: compactRestingOrders,
      activeOrders: compactActiveOrders,
      entryStatus: sourceWindow.entryStatus,
      status: sourceWindow.status,
      phase: sourceWindow.phase,
      crossedAboveNinety: sourceWindow.crossedAboveNinety,
      crossedAboveNinetyAt: sourceWindow.crossedAboveNinetyAt,
      exitTriggered: sourceWindow.exitTriggered,
      exitReason: sourceWindow.exitReason,
      scheduleStatus: sourceWindow.scheduleStatus,
      decision: sourceWindow.decision,
      sideScores: sourceWindow.sideScores,
      buzzer: compactBuzzer,
      quotes: compactQuotes,
    },
    events: (state.events || []).slice(0, 8).map(event => pick(event, ['at', 'message', 'type'])),
    persistence: pick(state.persistence, ['enabled', 'lastSavedAt', 'error']),
    orderSummary: pick(state.orderSummary, ['active', 'reservedCash']),
    marketStream: pick(state.marketStream, ['status']),
    feed: state.feed ? {
      source: state.feed.source || null,
      status: state.feed.status || null,
      lastBookAt: state.feed.lastBookAt ?? null,
      error: state.feed.error || null,
      btcPriceFeed: state.feed.btcPriceFeed || null,
      indicator: state.feed.indicator ? pick(state.feed.indicator, [
        'source', 'priceSource', 'status', 'historyStatus', 'historyCandles',
        'historyUpdatedAt', 'latestPrice', 'tickAt', 'tickAgeMs',
        'historyError', 'streamError', 'reconnectCount',
      ]) : null,
      startError: state.feed.startError || null,
    } : null,
    validation: state.validation || null,
    schedule: state.schedule || null,
    risk: state.risk || null,
    ledgerReset: state.ledgerReset || null,
    strategyMigration: state.strategyMigration || null,
  };
}

function startServer(bot, port, options = {}) {
  const historyExportToken = options.historyExportToken ?? process.env.PAPER_HISTORY_EXPORT_TOKEN ?? '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    if (pathname === '/api/admin/history-export') {
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      if (!historyExportToken) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'history_export_disabled' }));
        return;
      }
      if (!hasValidBearerToken(req, historyExportToken)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      const offsetText = url.searchParams.get('offset') ?? '0';
      const limitText = url.searchParams.get('limit') ?? '500';
      if (!/^\d+$/.test(offsetText) || !/^\d+$/.test(limitText)) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_pagination' }));
        return;
      }
      const offset = Number(offsetText);
      const limit = Number(limitText);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_pagination' }));
        return;
      }

      const exportData = bot.exportPaperHistory({ offset, limit });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'Content-Disposition': `attachment; filename="paper-history-${offset}.json"`,
        'Pragma': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(exportData));
      return;
    }
    if (pathname === '/api/healthz') {
      const state = bot.snapshot();
      const healthy = state.status !== 'blocked_or_error' && state.status !== 'ERROR';
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: healthy, mode: state.mode, status: state.status,
        modelStatus: state.model?.status, now: state.now }));
      return;
    }
    if (pathname === '/api/live-quotes') {
      const quotes = typeof bot.liveQuotesSnapshot === 'function'
        ? bot.liveQuotesSnapshot()
        : {
          now: Date.now(),
          windowStart: null,
          websocket: { status: 'WAITING', error: null },
          quotes: { UP: null, DOWN: null },
        };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(quotes));
      return;
    }
    if (pathname === '/api/dashboard-state') {
      const body = JSON.stringify(compactDashboardState(bot.snapshot()));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (pathname === '/api/state' || pathname === '/api/strategy/state') {
      const body = JSON.stringify(bot.snapshot());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PAIRED_HTML);
      return;
    }
    if (pathname === '/paired' || pathname === '/paired-dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PAIRED_HTML);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  server.listen(port, () => {
    console.log(`[dashboard] listening on :${port}`);
  });
  return server;
}

module.exports = startServer;
module.exports.compactDashboardState = compactDashboardState;
