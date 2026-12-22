'use strict';

const BinanceTickFeed = require('./binance-tick-feed');
const { cdf } = require('./probability-model');

const MINUTE_MS = 60_000;
const MOMENTUM_LOOKBACK_SECONDS = 5;
const BEAT_BUFFER_LOOKBACK_SECONDS = 15;
const KLINES_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=60';
const COMPONENT_WEIGHTS = Object.freeze({
  intrabarMomentum: 25,
  probabilityAcceleration: 25,
  volumePressure: 20,
  trendAlignment: 15,
  rsiMomentum: 10,
  breakoutConfirmation: 5,
});
const MINIMUM_SIDE_PROBABILITY = 0.55;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const finite = Number.isFinite;

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function medianOfThree(a, b, c) {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

function standardDeviation(values) {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(mean(values.map(value => (value - average) ** 2)));
}

function calculateEma(values, period) {
  if (values.length < period) return null;
  const alpha = 2 / (period + 1);
  let result = mean(values.slice(0, period));
  for (const value of values.slice(period)) result = value * alpha + result * (1 - alpha);
  return result;
}

function calculateRsi(values, period = 14) {
  if (values.length < period + 1) return null;
  const recent = values.slice(-period - 1);
  const changes = recent.slice(1).map((value, index) => value - recent[index]);
  const gains = changes.map(change => Math.max(0, change));
  const losses = changes.map(change => Math.max(0, -change));
  const averageGain = mean(gains);
  const averageLoss = mean(losses);
  if (averageLoss === 0) return averageGain > 0 ? 100 : 50;
  const relativeStrength = averageGain / averageLoss;
  return 100 - 100 / (1 + relativeStrength);
}

function averageTrueRange(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const recent = candles.slice(-period - 1);
  const ranges = recent.slice(1).map((candle, index) => Math.max(
    candle.high - candle.low,
    Math.abs(candle.high - recent[index].close),
    Math.abs(candle.low - recent[index].close),
  ));
  return mean(ranges);
}

function pointAtOrBefore(points, targetAt, maxAgeMs = 2_500) {
  // Binance aggregate-trade events append in timestamp order. Find the
  // rightmost eligible tick so duplicate millisecond timestamps keep the
  // same selection as the former backwards scan.
  let low = 0;
  let high = points.length - 1;
  let match = -1;
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    if (Number(points[middle].at) <= targetAt) {
      match = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (match < 0) return null;
  const point = points[match];
  return targetAt - Number(point.at) <= maxAgeMs ? point : null;
}

function averageAbsoluteMovement(priceHistory, tickAt, currentPrice, lookbackSeconds = BEAT_BUFFER_LOOKBACK_SECONDS) {
  if (!Array.isArray(priceHistory) || !(Number(currentPrice) > 0)
    || !Number.isFinite(Number(tickAt)) || !Number.isInteger(lookbackSeconds)
    || lookbackSeconds < 1) return null;

  const sampledPrices = [];
  for (let secondsAgo = lookbackSeconds; secondsAgo >= 1; secondsAgo -= 1) {
    const point = pointAtOrBefore(priceHistory, tickAt - secondsAgo * 1000);
    if (!point || !(Number(point.price) > 0)) return null;
    sampledPrices.push(Number(point.price));
  }
  sampledPrices.push(Number(currentPrice));
  return mean(sampledPrices.slice(1).map((price, index) => Math.abs(price - sampledPrices[index])));
}

function weightedScore(supports) {
  return Object.entries(COMPONENT_WEIGHTS)
    .reduce((total, [key, weight]) => total + weight * supports[key], 0);
}

function evaluateDirectionalIndicator({
  market,
  feed,
  minuteCandles,
  now,
  previousProbabilities = [],
  openingReference = null,
}) {
  let momentumProjection = null;
  const blocked = (status, reason, extras = {}) => ({
    status,
    reason,
    at: now,
    ...(momentumProjection ? { momentumProjection } : {}),
    ...extras,
  });

  const start = Number(market?.start);
  const end = Number(market?.end);
  const remainingSeconds = (end - now) / 1000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= now) {
    return blocked('WAITING', 'Waiting for the active BTC five-minute market.');
  }

  const tickAt = Number(feed?.tickAt);
  const spot = Number(feed?.price);
  const tickAgeMs = Number.isFinite(tickAt) ? Math.max(0, now - tickAt) : null;
  if (feed?.status !== 'CONNECTED' || !(spot > 0) || tickAgeMs == null || tickAgeMs > 3_000) {
    return blocked('WAITING_FOR_BTC', 'Waiting for a fresh Binance BTCUSDT aggregate-trade tick.', {
      spot: spot > 0 ? spot : null,
      tickAgeMs,
      feedStatus: feed?.status || 'WAITING',
    });
  }

  const currentCandle = feed.currentCandle;
  const binanceWindowOpen = Number(currentCandle?.open);
  if (Number(currentCandle?.start) !== start || !(binanceWindowOpen > 0)
    || currentCandle?.openSource !== 'BINANCE_KLINE') {
    return blocked('WAITING_FOR_WINDOW_OPEN', 'Waiting for the matching Binance five-minute candle open; this is a spot proxy, not Chainlink.', {
      spot,
      tickAgeMs,
      windowOpen: binanceWindowOpen > 0 ? binanceWindowOpen : null,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }
  const windowOpen = Number(openingReference?.price);
  if (Number(openingReference?.start) !== start || !(windowOpen > 0)) {
    return blocked(
      'WAITING_FOR_REFERENCE',
      'Waiting for Polymarket’s official price-to-beat reference for this exact window.',
      {
        spot,
        tickAgeMs,
        binanceWindowOpen,
        windowOpen: null,
        priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
        openingReferenceSource: null,
      },
    );
  }

  const priceHistory = Array.isArray(feed.priceHistory) ? feed.priceHistory : [];
  const momentumPoint = pointAtOrBefore(
    priceHistory,
    tickAt - MOMENTUM_LOOKBACK_SECONDS * 1000,
  );
  const elapsedSeconds = momentumPoint
    ? (tickAt - Number(momentumPoint.at)) / 1000
    : null;
  const beatBufferUsd = averageAbsoluteMovement(
    priceHistory,
    tickAt,
    spot,
    BEAT_BUFFER_LOOKBACK_SECONDS,
  );
  let velocityUsdPerSecond = null;
  if (momentumPoint && Number(momentumPoint.price) > 0
    && elapsedSeconds > 0 && Number.isFinite(beatBufferUsd)) {
    const referenceAdjustedSpot = windowOpen + (spot - binanceWindowOpen);
    const distanceFromBeat = referenceAdjustedSpot - windowOpen;
    velocityUsdPerSecond = (spot - Number(momentumPoint.price)) / elapsedSeconds;
    const adjustedUpBeatPrice = windowOpen + beatBufferUsd;
    const adjustedDownBeatPrice = windowOpen - beatBufferUsd;
    const distanceToUpBeatUsd = adjustedUpBeatPrice - referenceAdjustedSpot;
    const distanceToDownBeatUsd = referenceAdjustedSpot - adjustedDownBeatPrice;
    const upSecondsToBeat = distanceToUpBeatUsd <= 0
      ? 0
      : velocityUsdPerSecond > 0 ? distanceToUpBeatUsd / velocityUsdPerSecond : null;
    const downSecondsToBeat = distanceToDownBeatUsd <= 0
      ? 0
      : velocityUsdPerSecond < 0 ? distanceToDownBeatUsd / -velocityUsdPerSecond : null;
    momentumProjection = {
      method: '5-second BTCUSDT tick velocity; symmetric beat buffer is the mean absolute 1-second BTCUSDT movement sampled across the trailing 15 seconds.',
      momentumLookbackSeconds: MOMENTUM_LOOKBACK_SECONDS,
      bufferLookbackSeconds: BEAT_BUFFER_LOOKBACK_SECONDS,
      velocityUsdPerSecond,
      horizonVelocities: {
        '5s': Number(velocityUsdPerSecond.toFixed(6)),
      },
      beatBufferUsd,
      adjustedUpBeatPrice,
      adjustedDownBeatPrice,
      distanceFromBeatUsd: distanceFromBeat,
      distanceToUpBeatUsd,
      distanceToDownBeatUsd,
      upSecondsToBeat: Number.isFinite(upSecondsToBeat) ? upSecondsToBeat : null,
      downSecondsToBeat: Number.isFinite(downSecondsToBeat) ? downSecondsToBeat : null,
      upCanReachBeat: velocityUsdPerSecond > 0
        && Number.isFinite(upSecondsToBeat) && upSecondsToBeat <= remainingSeconds,
      downCanReachBeat: velocityUsdPerSecond < 0
        && Number.isFinite(downSecondsToBeat) && downSecondsToBeat <= remainingSeconds,
    };
  }
  if (!momentumProjection || !finite(Number(velocityUsdPerSecond))
    || !finite(Number(beatBufferUsd))) {
    return blocked('WARMUP', 'Waiting for fresh five-second BTC velocity and the full trailing 15-second movement buffer.', {
      spot,
      tickAgeMs,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }

  const closedCandles = (minuteCandles || [])
    .filter(candle => Number(candle.closeAt) < now
      && Number.isFinite(Number(candle.close))
      && Number(candle.close) > 0)
    .sort((left, right) => Number(left.start) - Number(right.start))
    .slice(-60);
  const currentMinute = feed.currentMinuteCandle;
  if (closedCandles.length < 22 || !currentMinute
    || now - Number(currentMinute.updatedAt) > 5_000) {
    return blocked('WARMUP', 'Waiting for fresh one-minute BTC history for EMA, RSI, and volatility calculations.', {
      spot,
      tickAgeMs,
      historyCandles: closedCandles.length,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }

  const atr = averageTrueRange(closedCandles, 14);
  const closes = closedCandles.map(candle => Number(candle.close));
  closes.push(spot);
  const ema9 = calculateEma(closes, 9);
  const ema21 = calculateEma(closes, 21);
  const rsi = calculateRsi(closes, 14);
  const recentCandles = closedCandles.slice(-22);
  const logReturns = recentCandles.slice(1).map((candle, index) => (
    Math.log(Number(candle.close) / Number(recentCandles[index].close))
  )).filter(finite);
  const volatilityPerMinute = Math.max(
    standardDeviation(logReturns) * spot,
    (Number(atr) || 0) * 0.4,
    spot * 0.00003,
  );
  if (!(atr > 0) || !finite(ema9) || !finite(ema21) || !finite(rsi)) {
    return blocked('WARMUP', 'Waiting for stable one-minute volatility and trend indicators.', {
      spot,
      tickAgeMs,
      historyCandles: closedCandles.length,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }

  const probabilityStd = Math.sqrt(
    volatilityPerMinute ** 2 * Math.max(remainingSeconds, 1) / 60
      + Math.max(atr * 0.15, spot * 0.00003) ** 2,
  );
  const referenceAdjustedSpot = windowOpen + (spot - binanceWindowOpen);
  const distanceFromBeat = referenceAdjustedSpot - windowOpen;
  const momentumForecastSeconds = Math.min(MOMENTUM_LOOKBACK_SECONDS, remainingSeconds);
  const momentumDriftUsd = finite(Number(velocityUsdPerSecond))
    ? Number(velocityUsdPerSecond) * momentumForecastSeconds
    : 0;
  const forecastDistanceFromBeat = distanceFromBeat + momentumDriftUsd;
  const upProbability = clamp(cdf(forecastDistanceFromBeat / probabilityStd), 0.02, 0.98);
  const downProbability = clamp(1 - upProbability, 0.02, 0.98);
  const conservativeUpProbability = clamp(
    cdf((forecastDistanceFromBeat - beatBufferUsd) / probabilityStd),
    0.02,
    0.98,
  );
  const conservativeDownProbability = clamp(
    cdf((-forecastDistanceFromBeat - beatBufferUsd) / probabilityStd),
    0.02,
    0.98,
  );
  if (momentumProjection) {
    Object.assign(momentumProjection, {
      momentumForecastSeconds,
      momentumDriftUsd,
      forecastDistanceFromBeatUsd: forecastDistanceFromBeat,
      forecastStdDevUsd: probabilityStd,
      upWinProbability: upProbability,
      downWinProbability: downProbability,
      conservativeUpProbability,
      conservativeDownProbability,
      minimumWinProbability: MINIMUM_SIDE_PROBABILITY,
    });
  }
  const priorProbability = [...previousProbabilities].reverse().find(sample => (
    now - Number(sample.at) >= 8_000
    && now - Number(sample.at) <= 20_000
    && finite(Number(sample.upProbability))
  ));
  const probabilityDelta = priorProbability ? upProbability - Number(priorProbability.upProbability) : 0;
  const probabilityAccelerationUp = clamp(0.5 + probabilityDelta / 0.08, 0, 1);

  const momentumSupports = [];
  for (const horizonSeconds of [MOMENTUM_LOOKBACK_SECONDS]) {
    const previous = pointAtOrBefore(priceHistory, tickAt - horizonSeconds * 1000);
    if (!previous || !(Number(previous.price) > 0)) {
      return blocked('WARMUP', `Waiting for ${horizonSeconds}-second BTC momentum history.`, {
        spot,
        tickAgeMs,
        atrUsd: atr,
        upProbability,
        downProbability: 1 - upProbability,
        priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
      });
    }
    const elapsedSeconds = (tickAt - Number(previous.at)) / 1000;
    if (!(elapsedSeconds > 0)) {
      return blocked('WARMUP', `Waiting for valid ${horizonSeconds}-second BTC momentum history.`, {
        spot,
        tickAgeMs,
        priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
      });
    }
    const expectedMove = Math.max(
      volatilityPerMinute * Math.sqrt(horizonSeconds / 60),
      spot * 0.000005,
    );
    const z = (spot - Number(previous.price)) / expectedMove;
    momentumSupports.push(clamp(0.5 + 0.5 * Math.tanh(z), 0, 1));
  }
  const momentumUp = mean(momentumSupports);
  const flow = typeof feed.tradeFlow === 'function' ? feed.tradeFlow(now) : null;
  const volumeUp = finite(Number(flow?.imbalance))
    ? clamp(0.5 + Number(flow.imbalance) / 2, 0, 1)
    : 0.5;

  const trendZ = ((ema9 - ema21) + 0.5 * (spot - ema21)) / atr;
  const trendUp = clamp(0.5 + 0.5 * Math.tanh(trendZ), 0, 1);
  const rsiUp = clamp((rsi - 35) / 30, 0, 1);
  const priorRange = closedCandles.slice(-5);
  const recentHigh = Math.max(...priorRange.map(candle => Number(candle.high)));
  const recentLow = Math.min(...priorRange.map(candle => Number(candle.low)));
  const breakoutUp = spot > recentHigh ? 1 : spot < recentLow ? 0 : 0.5;

  const upSupports = {
    intrabarMomentum: momentumUp,
    probabilityAcceleration: probabilityAccelerationUp,
    volumePressure: volumeUp,
    trendAlignment: trendUp,
    rsiMomentum: rsiUp,
    breakoutConfirmation: breakoutUp,
  };
  const downSupports = Object.fromEntries(
    Object.entries(upSupports).map(([key, value]) => [key, 1 - value]),
  );
  const upScore = weightedScore(upSupports);
  const downScore = weightedScore(downSupports);
  const technicalSide = upScore >= downScore ? 'UP' : 'DOWN';
  const side = velocityUsdPerSecond > 0 ? 'UP' : velocityUsdPerSecond < 0 ? 'DOWN' : technicalSide;
  const confidence = side === 'UP' ? upScore : downScore;
  const sideProbability = side === 'UP' ? upProbability : downProbability;
  const conservativeSideProbability = side === 'UP'
    ? conservativeUpProbability
    : conservativeDownProbability;
  const scoreGap = Math.abs(upScore - downScore);
  const directionConfirmed = conservativeSideProbability >= MINIMUM_SIDE_PROBABILITY;
  const status = directionConfirmed ? 'SIGNAL' : 'NO_SIGNAL';
  const reason = directionConfirmed
    ? `${side} 5-second momentum direction has a conservative estimated settlement probability of ${(conservativeSideProbability * 100).toFixed(1)}%, above the ${(MINIMUM_SIDE_PROBABILITY * 100).toFixed(0)}% entry minimum.`
    : `${side} 5-second momentum direction has a conservative estimated settlement probability of ${(conservativeSideProbability * 100).toFixed(1)}%, below the ${(MINIMUM_SIDE_PROBABILITY * 100).toFixed(0)}% entry minimum.`;

  const componentDetails = Object.fromEntries(
    Object.entries(upSupports).map(([key, value]) => [key, {
      weight: COMPONENT_WEIGHTS[key],
      upSupport: Number(value.toFixed(4)),
      downSupport: Number((1 - value).toFixed(4)),
    }]),
  );
  return {
    status,
    reason,
    at: now,
    side: directionConfirmed ? side : null,
    candidateSide: side,
    technicalCandidateSide: technicalSide,
    confidence: Number(confidence.toFixed(2)),
    upScore: Number(upScore.toFixed(2)),
    downScore: Number(downScore.toFixed(2)),
    scoreGap: Number(scoreGap.toFixed(2)),
    upProbability: Number(upProbability.toFixed(6)),
    downProbability: Number(downProbability.toFixed(6)),
    sideProbability: Number(sideProbability.toFixed(6)),
    conservativeUpProbability: Number(conservativeUpProbability.toFixed(6)),
    conservativeDownProbability: Number(conservativeDownProbability.toFixed(6)),
    conservativeSideProbability: Number(conservativeSideProbability.toFixed(6)),
    minimumWinProbability: MINIMUM_SIDE_PROBABILITY,
    momentumDriftUsd: Number(momentumDriftUsd.toFixed(6)),
    momentumForecastSeconds,
    forecastStdDevUsd: Number(probabilityStd.toFixed(6)),
    forecastDistanceFromBeatUsd: Number(forecastDistanceFromBeat.toFixed(6)),
    probabilityDelta: Number(probabilityDelta.toFixed(6)),
    probabilityAccelerationReady: Boolean(priorProbability),
    momentumProjection,
    spot,
    windowOpen,
    binanceWindowOpen,
    referenceAdjustedSpot,
    distanceUsd: distanceFromBeat,
    openingReferenceSource: openingReference.source || 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    secondsRemaining: Number(remainingSeconds.toFixed(1)),
    tickAgeMs,
    atrUsd: Number(atr.toFixed(4)),
    volatilityPerMinuteUsd: Number(volatilityPerMinute.toFixed(4)),
    ema9,
    ema21,
    rsi: Number(rsi.toFixed(2)),
    volumeImbalance: finite(Number(flow?.imbalance)) ? Number(flow.imbalance) : null,
    breakout: breakoutUp === 1 ? 'UP' : breakoutUp === 0 ? 'DOWN' : 'NONE',
    components: componentDetails,
    historyCandles: closedCandles.length,
    priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    warning: 'Conservative Gaussian settlement-probability estimate; not empirically calibrated or guaranteed. It uses five-second Binance momentum, a 15-second movement buffer, one-minute realized volatility, and the official Polymarket opening reference. Binance is not Chainlink settlement data.',
  };
}

class ClobBtcDirectionalIndicator {
  constructor({
    now = Date.now,
    fetchImpl = globalThis.fetch,
    feed,
  } = {}) {
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.feed = feed || new BinanceTickFeed({ now, fetchImpl });
    this.minuteCandles = [];
    this.historyStatus = 'WAITING';
    this.historyError = null;
    this.historyUpdatedAt = null;
    this.refreshing = null;
    this.running = false;
    this.historyTimer = null;
  }

  start() {
    if (this.running) return Promise.resolve();
    this.running = true;
    try {
      Promise.resolve(this.feed.start()).catch(error => {
        this.historyError = String(error?.message || error).slice(0, 180);
      });
    } catch (error) {
      this.historyError = String(error?.message || error).slice(0, 180);
    }
    void this.refreshMinuteHistory();
    this.historyTimer = setInterval(() => {
      void this.refreshMinuteHistory();
    }, MINUTE_MS);
    this.historyTimer.unref?.();
    return Promise.resolve();
  }

  stop() {
    this.running = false;
    clearInterval(this.historyTimer);
    this.historyTimer = null;
    this.feed.stop?.();
  }

  async refreshMinuteHistory() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      if (typeof this.fetchImpl !== 'function') {
        this.historyStatus = 'ERROR';
        this.historyError = 'Fetch is unavailable for Binance one-minute candle history.';
        return;
      }
      try {
        const response = await this.fetchImpl(KLINES_URL, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) throw new Error(`Binance one-minute history request failed (${response.status}).`);
        const rows = await response.json();
        const now = this.now();
        this.minuteCandles = rows.map(row => ({
          start: Number(row[0]),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]) || 0,
          closeAt: Number(row[6]),
        })).filter(candle => Number.isFinite(candle.start)
          && candle.open > 0 && candle.close > 0 && candle.closeAt < now)
          .slice(-60);
        this.historyUpdatedAt = now;
        this.historyStatus = this.minuteCandles.length >= 22 ? 'READY' : 'WARMING';
        this.historyError = null;
      } catch (error) {
        this.historyError = String(error?.message || error).slice(0, 180);
        this.historyStatus = this.minuteCandles.length >= 22 ? 'STALE' : 'ERROR';
      }
    })();
    try {
      await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }

  evaluate(market, now = this.now(), previousProbabilities = [], openingReference = null) {
    const historyStale = this.historyUpdatedAt == null || now - this.historyUpdatedAt > 120_000;
    const result = evaluateDirectionalIndicator({
      market,
      feed: this.feed,
      minuteCandles: this.minuteCandles,
      now,
      previousProbabilities,
      openingReference,
    });
    if (result.momentumProjection) return result;
    if (historyStale) {
      return {
        ...result,
        status: 'WAITING_FOR_HISTORY',
        reason: this.historyError || 'Waiting for fresh Binance one-minute BTC history.',
        at: now,
        historyCandles: this.minuteCandles.length,
      };
    }
    return result;
  }

  snapshot() {
    const feed = this.feed.snapshot();
    return {
      source: 'Binance BTCUSDT aggregate trades and one-minute klines',
      priceSource: 'Binance BTCUSDT spot proxy; not Chainlink',
      status: feed.status,
      historyStatus: this.historyStatus,
      historyCandles: this.minuteCandles.length,
      historyUpdatedAt: this.historyUpdatedAt,
      latestPrice: feed.price,
      tickAt: feed.tickAt,
      tickAgeMs: feed.tickAgeMs,
      historyError: this.historyError,
      streamError: feed.error,
      reconnectCount: feed.reconnectCount,
    };
  }
}

module.exports = {
  ClobBtcDirectionalIndicator,
  COMPONENT_WEIGHTS,
  MINIMUM_SIDE_PROBABILITY,
  KLINES_URL,
  averageAbsoluteMovement,
  averageTrueRange,
  calculateEma,
  calculateRsi,
  evaluateDirectionalIndicator,
  medianOfThree,
  pointAtOrBefore,
  weightedScore,
};
