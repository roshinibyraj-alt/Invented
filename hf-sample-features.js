'use strict';

const SIDES = Object.freeze(['UP', 'DOWN']);
const FIVE_SECONDS = 5000;
const THIRTY_SECONDS = 30000;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sign(value) {
  return value > 0 ? 1 : value < 0 ? -1 : 0;
}

function relativeMove(current, previous) {
  if (!(Number(current) > 0) || !(Number(previous) > 0)) return 0;
  return Number(current) / Number(previous) - 1;
}

function valueAtOrBefore(points, timestamp, field) {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (Number(points[index]?.at) <= timestamp && Number.isFinite(Number(points[index]?.[field]))) {
      return Number(points[index][field]);
    }
  }
  return null;
}

function totalSize(levels) {
  return (Array.isArray(levels) ? levels : [])
    .slice(0, 5)
    .reduce((sum, level) => sum + Math.max(0, Number(level?.size) || 0), 0);
}

function rollingVolume(trades, start, end, action) {
  return (Array.isArray(trades) ? trades : [])
    .filter((trade) => Number(trade.at) >= start && Number(trade.at) <= end
      && String(trade.action).toUpperCase() === action)
    .reduce((sum, trade) => sum + Math.max(0, Number(trade.shares) || 0), 0);
}

function directionHistory(points) {
  const directions = [];
  for (let index = 1; index < points.length; index += 1) {
    const before = Number(points[index - 1]?.mid);
    const current = Number(points[index]?.mid);
    if (Number.isFinite(before) && Number.isFinite(current) && before !== current) {
      directions.push(sign(current - before));
    }
  }
  return directions;
}

function historyFeatures(points) {
  const directions = directionHistory(points);
  const lastDirection = directions.at(-1) || 0;
  let streakLength = 0;
  if (lastDirection) {
    for (let index = directions.length - 1; index >= 0; index -= 1) {
      if (directions[index] !== lastDirection) break;
      streakLength += 1;
    }
  }
  let alternatingStreak = 0;
  let nextDirection = lastDirection;
  for (let index = directions.length - 1; index >= 0; index -= 1) {
    const direction = directions[index];
    if (alternatingStreak === 0 || direction !== nextDirection) {
      alternatingStreak += 1;
      nextDirection = direction;
    } else {
      break;
    }
  }
  const ratio = (count) => {
    const recent = directions.slice(-count);
    return recent.length ? recent.filter((direction) => direction > 0).length / recent.length : 0;
  };
  return {
    streak_len: streakLength || 1,
    streak_dir: lastDirection,
    alt_streak: alternatingStreak || 1,
    up_ratio_last5: ratio(5),
    up_ratio_last10: ratio(10),
  };
}

function buildSampleFeatures({
  side,
  market,
  quote,
  points = [],
  trades = [],
  btcPoints = [],
  btcOpen = null,
  openMid = null,
  previousOpenMid = null,
  isFirstTick = false,
  now = Date.now(),
}) {
  if (!SIDES.includes(side)) throw new Error('A BTC outcome side is required.');
  if (quote?.bestBid == null || quote?.bestAsk == null) return null;
  const bid = Number(quote?.bestBid);
  const ask = Number(quote?.bestAsk);
  if (!(bid >= 0 && bid < 1 && ask > 0 && ask < 1)) return null;
  const mid = (bid + ask) / 2;
  const start = Number(market?.start);
  const end = Number(market?.end);
  if (!(end > start)) return null;

  const history = points.filter((point) => Number.isFinite(Number(point.mid)));
  const previous5 = valueAtOrBefore(history, now - FIVE_SECONDS, 'mid');
  const previous30 = valueAtOrBefore(history, now - THIRTY_SECONDS, 'mid');
  const recentPrices = [...history.map((point) => Number(point.mid)), mid];
  const lowest = recentPrices.length ? Math.min(...recentPrices) : mid;
  const bids = (quote.bids || []).slice(0, 5);
  const asks = (quote.asks || []).slice(0, 5);
  const topBidSize = Math.max(0, Number(bids[0]?.size) || 0);
  const topAskSize = Math.max(0, Number(asks[0]?.size) || 0);
  const totalBid = totalSize(bids);
  const totalAsk = totalSize(asks);
  const bookTotal = totalBid + totalAsk;
  const bidLargest = Math.max(0, ...bids.map((level) => Number(level?.size) || 0));
  const askLargest = Math.max(0, ...asks.map((level) => Number(level?.size) || 0));
  const sizeImbalance = bookTotal ? (totalBid - totalAsk) / bookTotal : 0;
  const wallSide = bidLargest >= askLargest * 1.5 ? 1
    : askLargest >= bidLargest * 1.5 ? -1 : 0;

  const currentBuy = rollingVolume(trades, now - FIVE_SECONDS, now, 'BUY');
  const currentSell = rollingVolume(trades, now - FIVE_SECONDS, now, 'SELL');
  const previousBuy = rollingVolume(trades, now - 2 * FIVE_SECONDS, now - FIVE_SECONDS, 'BUY');
  const previousSell = rollingVolume(trades, now - 2 * FIVE_SECONDS, now - FIVE_SECONDS, 'SELL');
  const buyRate = currentBuy / 5;
  const sellRate = currentSell / 5;
  const totalRate = buyRate + sellRate;
  const previousRate = (previousBuy + previousSell) / 5;
  const signedBtcDirection = side === 'UP' ? 1 : -1;
  const currentBtc = valueAtOrBefore(btcPoints, now, 'price');
  const priorBtc = valueAtOrBefore(btcPoints, now - THIRTY_SECONDS, 'price');
  const btcDelta = currentBtc && Number(btcOpen) > 0
    ? signedBtcDirection * relativeMove(currentBtc, btcOpen) : 0;
  const btcMomentum = currentBtc && priorBtc
    ? signedBtcDirection * relativeMove(currentBtc, priorBtc) : 0;
  const featureHistory = historyFeatures(history);
  const bidP1 = Number(bids[0]?.price) || bid;
  const bidP5 = Number(bids.at(-1)?.price) || bidP1;
  const askP1 = Number(asks[0]?.price) || ask;
  const askP5 = Number(asks.at(-1)?.price) || askP1;
  const open = openMid != null && Number.isFinite(Number(openMid)) ? Number(openMid) : mid;
  const hasPreviousOpen = previousOpenMid != null && Number.isFinite(Number(previousOpenMid));
  const volTotal = currentBuy + currentSell;

  return {
    is_first_tick: isFirstTick ? 1 : 0,
    secs_norm: clamp((end - now) / (end - start), 0, 1),
    mid,
    spread: ask - bid,
    price_from_open: mid - open,
    dist_from_low: mid - lowest,
    mom_5s: previous5 == null ? 0 : relativeMove(mid, previous5),
    mom_30s: previous30 == null ? 0 : relativeMove(mid, previous30),
    mom_accel: (previous5 == null ? 0 : relativeMove(mid, previous5))
      - (previous30 == null ? 0 : relativeMove(mid, previous30)),
    ob_imbalance: topBidSize + topAskSize
      ? (topBidSize - topAskSize) / (topBidSize + topAskSize) : 0,
    depth_ratio: totalAsk > 0 ? totalBid / totalAsk : 0,
    wall_side: wallSide,
    top_bid_size: topBidSize,
    top_ask_size: topAskSize,
    vol_imbalance: volTotal > 0 ? (currentBuy - currentSell) / volTotal : 0,
    vol_delta_rate: buyRate - sellRate,
    vol_buy_rate: buyRate,
    vol_sell_rate: sellRate,
    vol_acceleration: totalRate - previousRate,
    btc_delta_norm: btcDelta,
    btc_mom_30s: btcMomentum,
    btc_aligned: sign(btcMomentum),
    ...featureHistory,
    total_bid_size: totalBid,
    total_ask_size: totalAsk,
    size_imbalance: sizeImbalance,
    bid_ask_slope: (askP5 - askP1) - (bidP1 - bidP5),
    prev_open_mid_delta: hasPreviousOpen ? open - Number(previousOpenMid) : 0,
  };
}

module.exports = { buildSampleFeatures, historyFeatures, relativeMove };
