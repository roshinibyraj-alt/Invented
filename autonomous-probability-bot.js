'use strict';

const { ProbabilityBot } = require('./probability-bot');
const ChainlinkOnlyProbabilityFeed = require('./chainlink-only-probability-feed');
const {
  fit,
  featuresFromForecast,
  predict,
  summary,
  MIN_ENTRY_VALIDATION_SAMPLES,
  MAX_ENTRY_BRIER_SCORE,
} = require('./autonomous-learning-model');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'invented-btc5m-autonomous-model-reset-20261217-v1';
const MODEL_DATA_SOURCE_ID = 'polymarket-chainlink-data-streams-only-v1';
const PREVIOUS_MODEL_DATA_SOURCE_ID = 'binance-btcusdt-aggtrade-v1';
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-autonomous-learning-v1',
  name: 'BTC 5m · autonomous probability learner',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  startingCapital: STARTING_CAPITAL,
  decisionWindowSecondsRemaining: Object.freeze([60, 120]),
  minimumConservativeEdge: 0.03,
  minimumEntryValidationSamples: MIN_ENTRY_VALIDATION_SAMPLES,
  maximumEntryBrierScore: MAX_ENTRY_BRIER_SCORE,
  maxStakePerWindowPct: 0.01,
  maxOpenExposurePct: 0.05,
  kellyFraction: 0.25,
  trainingSamplesPerWindow: 1,
  exitRule: 'Hold paper positions through official market resolution. No early take-profit or stop-loss.',
  sizing: 'Quarter-Kelly from conservative, fee-adjusted edge, capped at 1% of settled capital per window and 5% total unresolved exposure.',
  execution: 'Paper-only taker buys sweep fresh visible asks with the current market fee schedule; no wallet or live order code.',
  warning: 'All BTC price, momentum, and volatility inputs come only from the authenticated Polymarket Chainlink Data Streams feed; Binance fallback is disabled. The official opening reference comes from Polymarket. A feed-source change resets model calibration but preserves paper trades and balance. Provisional entries require 40 paired settled Chainlink forecasts, a 0.003 Brier improvement over raw, and candidate Brier below 0.300. Scores below 0.250 are fully validated against the 50/50 baseline.',
});

const SIDES = Object.freeze(['UP', 'DOWN']);
const EPS = 1e-7;
const MAX_SAMPLES = 1200;
const MAX_SCHEDULES = 500;

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function unitFee(price, fees) {
  return fees.rate * Math.pow(price * (1 - price), fees.exponent);
}

function roundShares(value) {
  return Math.floor(Math.max(0, value) * 1e6 + 1e-8) / 1e6;
}

function binarySideProbability(model, side, field = 'up') {
  if (side === 'UP') return Number(model[field === 'lower' ? 'lowerUp' : field]);
  return Number(model[field === 'lower' ? 'lowerDown' : field === 'up' ? 'down' : field]);
}

class AutonomousProbabilityBot extends ProbabilityBot {
  constructor(options = {}) {
    const feed = options.feed || new ChainlinkOnlyProbabilityFeed({
      now: options.now || Date.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
    });
    super({ ...options, feed });
    this.accounts = { '5m': emptyAccount() };
    this.entriesPaused = false;
    this.learnerState = fit([]);
    this.lastFittedSampleCount = 0;
    this.lastTrainingDigest = '';
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.archivedValidationBySource = {};
    this.tradeSequence = 0;
    this.windowSchedules = {};
    this.records['5m'].decision = null;
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = { windowStart: Number(market.start), attempts: {} };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_SCHEDULES)) delete this.windowSchedules[old];
    }
    return this.windowSchedules[key];
  }

  decideOnce(schedule, action, reason, detail = {}) {
    if (schedule.attempts.autonomous) return schedule.attempts.autonomous;
    const attempt = {
      status: action,
      action,
      reason,
      at: this.now(),
      ...detail,
    };
    schedule.attempts.autonomous = attempt;
    this.dirty = true;
    return attempt;
  }

  recordLearningForecast(market, rawModel, learnedModel, now) {
    const remainingSeconds = (market.end - now) / 1000;
    if (remainingSeconds < 60 || remainingSeconds > 120
      || this.validationSamples.some((sample) => sample.windowStart === market.start)) return;

    const features = featuresFromForecast(rawModel);
    const scores = Object.fromEntries(SIDES.map((side) => {
      const quote = this.records['5m'].quotes[side];
      return [side, {
        bestBid: quote?.bestBid ?? null,
        bestAsk: quote?.bestAsk ?? null,
        exchangeAt: quote?.exchangeAt ?? null,
        fresh: !!this.fresh(quote, market, side, now),
      }];
    }));
    this.validationSamples.unshift({
      marketId: String(market.id),
      marketSlug: market.slug,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      observedAt: now,
      secondsRemaining: remainingSeconds,
      baseProbabilityUp: Number(rawModel.up),
      rawProbabilityUpAtCapture: Number(rawModel.up),
      candidateProbabilityUpAtCapture: Number(learnedModel.candidateUp ?? learnedModel.up),
      learnedProbabilityUpAtCapture: Number(learnedModel.up),
      modelDataSourceId: MODEL_DATA_SOURCE_ID,
      probabilityUp: Number(learnedModel.up),
      probabilityDown: Number(learnedModel.down),
      lowerUp: Number(learnedModel.lowerUp),
      lowerDown: Number(learnedModel.lowerDown),
      uncertaintyMargin: Number(rawModel.uncertaintyMargin),
      spot: Number(rawModel.spot),
      beatPrice: Number(rawModel.beatPrice),
      distanceUsd: Number(rawModel.distanceUsd),
      momentumUsdPerSecond: Number(rawModel.momentumUsdPerSecond),
      expectedRemainingMoveUsd: Number(rawModel.expectedRemainingMoveUsd),
      sigmaPerRootSecond: Number(rawModel.sigmaPerRootSecond),
      basisUncertaintyUsd: Number(rawModel.basisUncertaintyUsd),
      learnerConfidence: Number(learnedModel.learnerConfidence) || 0,
      learningFeatures: features,
      quotes: scores,
      winner: null,
      resolvedAt: null,
      confirmedAt: null,
      lastResolutionCheckAt: 0,
      candidateWinner: null,
      candidateFirstSeenAt: null,
    });
    this.validationSamples = this.validationSamples.slice(0, MAX_SAMPLES);
    this.dirty = true;
  }

  candidateScores(market, model, now) {
    const fees = feeSchedule(market);
    return Object.fromEntries(SIDES.map((side) => {
      const quote = this.records['5m'].quotes[side];
      const fresh = this.fresh(quote, market, side, now);
      const rawAsk = quote?.bestAsk;
      const ask = fresh && rawAsk != null && Number.isFinite(Number(rawAsk))
        && Number(rawAsk) > 0 && Number(rawAsk) < 1 ? Number(rawAsk) : NaN;
      const lowerProbability = binarySideProbability(model, side, 'lower');
      const perShareFee = fresh && fees && Number.isFinite(ask)
        ? unitFee(ask, fees) : NaN;
      const allInBestAsk = ask + perShareFee;
      const rawBid = quote?.bestBid;
      const bid = fresh && rawBid != null && Number.isFinite(Number(rawBid))
        && Number(rawBid) > 0 && Number(rawBid) < 1 ? Number(rawBid) : null;
      return [side, {
        probability: binarySideProbability(model, side, 'up'),
        lowerProbability,
        bestBid: bid,
        bestAsk: Number.isFinite(ask) ? ask : null,
        feePerShare: Number.isFinite(perShareFee) ? perShareFee : null,
        allInBestAsk: Number.isFinite(allInBestAsk) ? allInBestAsk : null,
        conservativeEdge: Number.isFinite(lowerProbability - allInBestAsk)
          ? lowerProbability - allInBestAsk : null,
        fresh: !!fresh,
        feeDataAvailable: !!fees,
      }];
    }));
  }

  sizeFor(candidate, market, now) {
    const account = this.accounts['5m'];
    const fees = feeSchedule(market);
    const price = Number(candidate.allInBestAsk);
    const probability = Number(candidate.lowerProbability);
    if (!fees || !(price > 0 && price < 1) || !(probability > price)) return null;

    const closedCapital = Math.max(0, Number(account.initialCapital)
      + account.history.reduce((sum, trade) => sum + (Number(trade.pnl) || 0), 0));
    const unresolvedCost = account.positions.reduce((sum, position) =>
      sum + Math.max(0, Number(position.cost) || 0) + Math.max(0, Number(position.entryFees) || 0), 0);
    const perWindowCap = closedCapital * STRATEGY.maxStakePerWindowPct;
    const totalExposureRemaining = Math.max(0,
      closedCapital * STRATEGY.maxOpenExposurePct - unresolvedCost);
    const kelly = Math.max(0, (probability - price) / (1 - price));
    const rawStake = closedCapital * kelly * STRATEGY.kellyFraction;
    const stake = Math.min(rawStake, perWindowCap, totalExposureRemaining,
      Math.max(0, Number(account.cash) || 0));
    if (!(stake >= 1)) return null;
    return {
      stake,
      rawKellyStake: rawStake,
      kellyFraction: kelly,
      perWindowCap,
      totalExposureRemaining,
      closedCapital,
      fees,
      now,
    };
  }

  buildBuyPlan(market, side, budget, fees, lowerProbability) {
    const record = this.records['5m'];
    const book = this.entryBook(record, market, side);
    let remainingBudget = budget;
    let shares = 0;
    let grossCost = 0;
    let totalFees = 0;
    const fills = [];
    for (const level of book.asks) {
      const price = Number(level.price);
      const available = Number(level.size);
      if (!(price > 0 && price < 1 && available > EPS)) continue;
      const feePerShare = unitFee(price, fees);
      if (lowerProbability - price - feePerShare
        < STRATEGY.minimumConservativeEdge - 1e-9) break;
      const allIn = price + feePerShare;
      let fillShares = roundShares(Math.min(available, Math.max(0, remainingBudget - 0.00002) / allIn));
      if (!(fillShares > EPS)) break;
      let cost = fillShares * price;
      let fee = Number((fillShares * feePerShare).toFixed(5));
      let total = cost + fee;
      for (let attempt = 0; total > remainingBudget + 1e-7 && attempt < 4; attempt += 1) {
        fillShares = roundShares(fillShares - Math.max(0.000001, (total - remainingBudget) / allIn + 0.000001));
        cost = fillShares * price;
        fee = Number((fillShares * feePerShare).toFixed(5));
        total = cost + fee;
      }
      if (!(fillShares > EPS) || total > remainingBudget + 1e-7) break;
      fills.push({ price, shares: fillShares, grossCost: cost, fees: fee, at: this.now() });
      shares += fillShares;
      grossCost += cost;
      totalFees += fee;
      remainingBudget -= cost + fee;
      level.size = Math.max(0, available - fillShares);
    }
    if (!(shares >= 1)) return null;
    return {
      requestedStake: budget,
      shares,
      grossCost,
      fees: totalFees,
      totalCost: grossCost + totalFees,
      averageFillPrice: grossCost / shares,
      effectiveAverageCost: (grossCost + totalFees) / shares,
      remainingBudget: Math.max(0, remainingBudget),
      fills,
    };
  }

  recordModelDecision(record, schedule, action, reason, detail = {}) {
    const attempt = this.decideOnce(schedule, action, reason, detail);
    this.decide(record, action, reason, detail);
    return attempt;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)
      || now >= Number(market.end) || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) this.decide(record, 'WAIT', 'Waiting for an open current BTC five-minute market.');
      return;
    }

    const schedule = this.scheduleFor(market);
    const elapsedSeconds = (now - Number(market.start)) / 1000;
    const secondsRemaining = (Number(market.end) - now) / 1000;
    const rawModel = this.feed.evaluate(market);
    const learnedModel = predict(rawModel, this.learnerState, this.validationSamples);
    record.model = learnedModel;

    if (rawModel.status !== 'READY') {
      this.decide(record, 'WAIT', rawModel.reason || 'Waiting for fresh probability-model inputs.');
      return;
    }

    this.recordLearningForecast(market, rawModel, learnedModel, now);
    const scores = this.candidateScores(market, learnedModel, now);
    record.edges = scores;
    const priorAttempt = schedule.attempts.autonomous;
    if (priorAttempt) {
      this.decide(record, priorAttempt.action, priorAttempt.reason, priorAttempt);
      return;
    }

    if (secondsRemaining > STRATEGY.decisionWindowSecondsRemaining[1]) {
      this.decide(record, 'WAIT', 'Model is ready; decision window opens with 120 seconds remaining.', {
        secondsRemaining, sideScores: scores,
      });
      return;
    }
    if (secondsRemaining < STRATEGY.decisionWindowSecondsRemaining[0]) {
      this.recordModelDecision(record, schedule, 'SKIPPED',
        'The 60–120 second decision window passed without a valid model entry.', {
          elapsedSeconds, secondsRemaining, sideScores: scores,
        });
      return;
    }
    if (learnedModel.tradeEligible !== true) {
      this.recordModelDecision(record, schedule, 'NO_TRADE',
        learnedModel.learningGuard || 'Model calibration has not passed the entry validation checks.', {
          elapsedSeconds,
          secondsRemaining,
          sideScores: scores,
          entryValidationSamples: learnedModel.entryValidationSamples || 0,
          minimumEntryValidationSamples: STRATEGY.minimumEntryValidationSamples,
          candidateBrierScore: learnedModel.candidateBrierScore ?? null,
          entryBrierThreshold: STRATEGY.maximumEntryBrierScore,
        });
      return;
    }

    const quotesFresh = SIDES.every((side) => {
      const quote = record.quotes[side];
      const ask = quote?.bestAsk;
      return this.fresh(quote, market, side, now) && ask != null
        && Number.isFinite(Number(ask)) && Number(ask) > 0 && Number(ask) < 1;
    });
    if (!quotesFresh) {
      this.decide(record, 'WAIT', 'Waiting for fresh UP and DOWN ask books before choosing a side.', {
        secondsRemaining, sideScores: scores,
      });
      return;
    }
    const fees = feeSchedule(market);
    if (!fees) {
      this.recordModelDecision(record, schedule, 'SKIPPED',
        'Current market fee data is unavailable; no estimate or trade was made.', {
          secondsRemaining, sideScores: scores,
        });
      return;
    }

    const ranked = SIDES.map((side) => ({ side, ...scores[side] }))
      .filter((candidate) => Number.isFinite(candidate.conservativeEdge))
      .sort((a, b) => b.conservativeEdge - a.conservativeEdge);
    const best = ranked[0];
    if (!best || best.conservativeEdge < STRATEGY.minimumConservativeEdge) {
      this.recordModelDecision(record, schedule, 'NO_TRADE',
        `Neither side has the minimum ${(STRATEGY.minimumConservativeEdge * 100).toFixed(1)}¢ conservative edge after fees.`, {
          secondsRemaining, sideScores: scores,
        });
      return;
    }
    if (ranked.length > 1 && Math.abs(best.conservativeEdge - ranked[1].conservativeEdge) < 0.005) {
      this.recordModelDecision(record, schedule, 'NO_TRADE',
        'UP and DOWN value estimates are too close to rank reliably; model abstained.', {
          secondsRemaining, sideScores: scores,
        });
      return;
    }
    const sizing = this.sizeFor(best, market, now);
    if (!sizing) {
      this.recordModelDecision(record, schedule, 'NO_TRADE',
        'The risk-limited Kelly size was below $1 or available paper cash was insufficient.', {
          secondsRemaining, sideScores: scores,
        });
      return;
    }
    const plan = this.buildBuyPlan(market, best.side, sizing.stake, fees, best.lowerProbability);
    if (!plan) {
      this.recordModelDecision(record, schedule, 'NO_TRADE',
        'No visible ask depth met the model’s conservative edge after fees.', {
          secondsRemaining, sideScores: scores, requestedStake: sizing.stake,
        });
      return;
    }

    const position = {
      id: `autonomous-${market.start}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[best.side],
      side: best.side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      status: 'OPEN',
      ...plan,
      initialShares: plan.shares,
      entryPrice: plan.averageFillPrice,
      cost: plan.grossCost,
      initialCost: plan.grossCost,
      entryFees: plan.fees,
      fees: plan.fees,
      exitFees: 0,
      proceeds: 0,
      payout: 0,
      sales: [],
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      openedAt: now,
      mark: null,
      entryProbability: best.probability,
      conservativeProbability: best.lowerProbability,
      expectedEdge: best.conservativeEdge,
      stakePercent: sizing.closedCapital > 0 ? plan.totalCost / sizing.closedCapital : 0,
      kellyFraction: sizing.kellyFraction,
      entryModel: {
        probabilityUp: learnedModel.up,
        probabilityDown: learnedModel.down,
        lowerUp: learnedModel.lowerUp,
        lowerDown: learnedModel.lowerDown,
        learnerConfidence: learnedModel.learnerConfidence || 0,
        learnerSamples: learnedModel.learnerSamples || 0,
        spot: learnedModel.spot,
        beatPrice: learnedModel.beatPrice,
        distanceUsd: learnedModel.distanceUsd,
        momentumUsdPerSecond: learnedModel.momentumUsdPerSecond,
        expectedRemainingMoveUsd: learnedModel.expectedRemainingMoveUsd,
        askAtDecision: best.bestAsk,
        feePerShareAtBestAsk: best.feePerShare,
        conservativeEdge: best.conservativeEdge,
        requestedStake: sizing.stake,
        actualAllInCost: plan.totalCost,
        sizingMethod: 'quarter-Kelly, capped at 1% per window and 5% total unresolved exposure',
      },
      signalReason: `Model selected ${best.side}: conservative probability ${(best.lowerProbability * 100).toFixed(1)}% versus best ask $${best.bestAsk.toFixed(3)} plus fees; conservative edge ${(best.conservativeEdge * 100).toFixed(1)}¢.`,
    };
    const account = this.accounts['5m'];
    account.cash -= plan.totalCost;
    account.positions.unshift(position);
    position.mark = this.mark(position, record.quotes[best.side], now);
    for (const fill of plan.fills) {
      const level = record.entryDepths?.[best.side]?.levels?.[fill.price];
      if (level) level.available = Math.max(0, Number(level.available) - fill.shares);
    }
    this.recordModelDecision(record, schedule, 'TRADED',
      `${best.side} selected at ${(secondsRemaining).toFixed(0)} seconds left; bought ${plan.shares.toFixed(2)} shares for $${plan.totalCost.toFixed(2)} including fees.`, {
        side: best.side,
        secondsRemaining,
        sideScores: scores,
        shares: plan.shares,
        stake: plan.totalCost,
        averageEntryPrice: plan.averageFillPrice,
        positionId: position.id,
        expectedEdge: best.conservativeEdge,
      });
    this.log(`${position.signalReason} Size $${plan.totalCost.toFixed(2)}; hold to official resolution.`);
    this.dirty = true;
  }

  async settle(now) {
    const before = new Set(this.accounts['5m'].history.map((trade) => trade.id));
    await super.settle(now);

    const resolved = this.validationSamples.filter((sample) =>
      sample.winner === 'UP' || sample.winner === 'DOWN');
    const trainingDigest = resolved.map((sample) =>
      `${sample.windowStart}:${sample.winner}`).join('|');
    if (trainingDigest !== this.lastTrainingDigest) {
      this.learnerState = fit(resolved);
      this.lastFittedSampleCount = resolved.length;
      this.lastTrainingDigest = trainingDigest;
      this.dirty = true;
    }

    for (const trade of this.accounts['5m'].history) {
      if (before.has(trade.id) || trade.modelReview || !trade.entryModel) continue;
      trade.modelReview = this.outcomeReview(trade);
      const label = trade.winner === trade.side ? 'WIN' : 'LOSS';
      this.log(`${label} review: ${trade.modelReview.summary}`);
      this.dirty = true;
    }
  }

  outcomeReview(trade) {
    const entry = trade.entryModel || {};
    const winning = trade.winner === trade.side;
    const probability = Number(entry.probabilityUp);
    const sideProbability = trade.side === 'UP' ? probability : 1 - probability;
    const conservativeProbability = Number(trade.conservativeProbability);
    const distance = Number(entry.distanceUsd);
    const momentum = Number(entry.momentumUsdPerSecond);
    const directionalDistance = trade.side === 'UP' ? distance : -distance;
    const directionalMomentum = trade.side === 'UP' ? momentum : -momentum;
    const supportsSide = directionalDistance > 0 && directionalMomentum > 0
      ? 'BTC distance from the beat price and recent momentum both supported the selected side.'
      : directionalDistance < 0 && directionalMomentum < 0
        ? 'BTC distance from the beat price and recent momentum both opposed the selected side.'
        : 'BTC distance and recent momentum did not both point in the same direction.';
    const title = winning ? 'Win review' : 'Loss review';
    const summaryText = `${trade.side} ${winning ? 'won' : 'lost'}; the entry estimate was ${(sideProbability * 100).toFixed(1)}% `
      + `(${(conservativeProbability * 100).toFixed(1)}% conservative) with a ${(Number(trade.expectedEdge) * 100).toFixed(1)}¢ `
      + `estimated edge after fees. ${supportsSide}`;
    return {
      title,
      at: trade.closedAt,
      outcome: winning ? 'WIN' : 'LOSS',
      sideProbability,
      conservativeProbability,
      expectedEdge: Number(trade.expectedEdge),
      distanceUsd: distance,
      momentumUsdPerSecond: momentum,
      summary: `${summaryText} This settled example is included in chronological model learning; it does not prove what caused the result.`,
    };
  }

  validationSummary() {
    return summary(this.validationSamples, this.learnerState);
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.validationSamples = [];
    this.learnerState = fit([]);
    this.archivedValidationBySource = {};
    this.lastFittedSampleCount = 0;
    this.lastTrainingDigest = '';
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'User requested the autonomous paper model and a fresh history.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the prior paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} for the autonomous probability model.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid autonomous BTC paper ledger.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || trade.strategyId !== STRATEGY.id
        || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0)
        || !Number.isFinite(Number(trade.grossCost))
        || !Number.isFinite(Number(trade.entryFees))
        || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('Invalid trade record in the autonomous BTC ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
    const savedDataSourceId = saved.modelDataSourceId || PREVIOUS_MODEL_DATA_SOURCE_ID;
    const savedValidationSamples = (Array.isArray(saved.validationSamples)
      ? saved.validationSamples : []).slice(0, MAX_SAMPLES);
    this.archivedValidationBySource = saved.archivedValidationBySource
      && typeof saved.archivedValidationBySource === 'object'
      ? { ...saved.archivedValidationBySource } : {};
    if (savedDataSourceId === MODEL_DATA_SOURCE_ID) {
      this.validationSamples = savedValidationSamples;
    } else {
      const archived = Array.isArray(this.archivedValidationBySource[savedDataSourceId])
        ? this.archivedValidationBySource[savedDataSourceId] : [];
      this.archivedValidationBySource[savedDataSourceId] = [...archived, ...savedValidationSamples]
        .slice(-MAX_SAMPLES);
      this.validationSamples = [];
      this.log('Moved prior Binance-based calibration forecasts to an inactive archive; paper trades, open positions, and balance are preserved. Chainlink-only calibration starts fresh.');
    }
    this.windowSchedules = {};
    for (const [key, schedule] of Object.entries(saved.windowSchedules || {})) {
      if (!schedule || !Number.isFinite(Number(schedule.windowStart))) continue;
      const attempt = schedule.attempts?.autonomous;
      this.windowSchedules[key] = {
        windowStart: Number(schedule.windowStart),
        attempts: attempt ? { autonomous: attempt } : {},
      };
    }
    this.learnerState = savedDataSourceId === MODEL_DATA_SOURCE_ID && saved.learnerState
      && Array.isArray(saved.learnerState.weights)
      && saved.learnerState.weights.length === 3
      ? saved.learnerState : fit(this.validationSamples);
    this.lastFittedSampleCount = savedDataSourceId === MODEL_DATA_SOURCE_ID
      ? Number(saved.lastFittedSampleCount) || this.learnerState.sampleCount || 0 : 0;
    this.lastTrainingDigest = this.validationSamples
      .filter((sample) => sample.winner === 'UP' || sample.winner === 'DOWN')
      .map((sample) => `${sample.windowStart}:${sample.winner}`).join('|');
    const record = this.records['5m'];
    record.lastExitAt = Math.max(0, ...account.history.map((trade) => Number(trade.closedAt) || 0));
    record.entryDepths = saved.entryDepths || {};
    record.exitDepths = saved.exitDepths || {};
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      modelDataSourceId: MODEL_DATA_SOURCE_ID,
      archivedValidationBySource: this.archivedValidationBySource,
      entryDepths: this.records['5m'].entryDepths || {},
      exitDepths: this.records['5m'].exitDepths || {},
      validationSamples: this.validationSamples,
      windowSchedules: this.windowSchedules,
      learnerState: this.learnerState,
      lastFittedSampleCount: this.lastFittedSampleCount,
      lastTrainingDigest: this.lastTrainingDigest,
      ledgerReset: this.ledgerReset,
      savedAt: this.now(),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.lastSavedAt = this.now();
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error.message;
      throw error;
    }
  }

  snapshot() {
    const base = super.snapshot();
    const now = this.now();
    const record = this.records['5m'];
    const market = record.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || null : null;
    const model = record.model || { status: 'WAITING', reason: 'Waiting for probability-model inputs.' };
    const accounts = base.accounts || { '5m': this.account('5m', now) };
    const currentWindow = market ? {
      title: market.title,
      marketId: market.id,
      slug: market.slug,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      phase: schedule?.attempts?.autonomous?.action || record.status,
      status: record.status,
      decision: record.decision || null,
      sideScores: record.edges || null,
      quotes: Object.fromEntries(SIDES.map((side) => {
        const quote = record.quotes[side];
        const fresh = this.fresh(quote, market, side, now);
        return [side, fresh ? {
          bestBid: quote.bestBid,
          bestAsk: quote.bestAsk,
          updatedAt: quote.updatedAt,
          exchangeAt: quote.exchangeAt,
        } : null];
      })),
      entries: [...accounts['5m'].positions, ...accounts['5m'].history]
        .filter((trade) => Number(trade.windowStart) === Number(market.start))
        .map((trade) => ({
          positionId: trade.id,
          side: trade.side,
          shares: trade.initialShares,
          ask: trade.entryPrice,
          openedAt: trade.openedAt,
          status: trade.status,
          probability: trade.entryProbability,
        })),
    } : null;
    const learning = this.validationSummary();
    return {
      ...base,
      mode: 'PAPER',
      strategy: STRATEGY,
      model: {
        ...model,
        type: 'BTC movement ensemble with online logistic learning',
        training: learning,
        learnerState: {
          status: this.learnerState.status,
          sampleCount: this.learnerState.sampleCount,
          minimumSamples: this.learnerState.minimumSamples,
          confidence: this.learnerState.confidence,
          weights: this.learnerState.weights,
        },
      },
      validation: learning,
      feed: this.feed.snapshot(),
      currentWindow,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      schedule: schedule ? { ...schedule } : null,
      risk: {
        availableCash: accounts['5m'].cash,
        maxStakePerWindowPct: STRATEGY.maxStakePerWindowPct,
        maxOpenExposurePct: STRATEGY.maxOpenExposurePct,
        minimumConservativeEdge: STRATEGY.minimumConservativeEdge,
      },
    };
  }
}

AutonomousProbabilityBot.STRATEGY = STRATEGY;
AutonomousProbabilityBot.STARTING_CAPITAL = STARTING_CAPITAL;
AutonomousProbabilityBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
AutonomousProbabilityBot.MODEL_DATA_SOURCE_ID = MODEL_DATA_SOURCE_ID;
AutonomousProbabilityBot.PREVIOUS_STRATEGY_ID = 'invented-btc5m-opposite-market-rung-ladder-v2';

module.exports = AutonomousProbabilityBot;
