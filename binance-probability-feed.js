'use strict';

const ProbabilityFeed = require('./probability-feed');
const BinanceBeatFeed = require('./binance-beat-feed');
const { probabilityModel } = require('./probability-model');

const HISTORY_WINDOW_MS = 650_000;

class BinanceProbabilityFeed extends ProbabilityFeed {
  constructor(options = {}) {
    super({
      ...options,
      apiKey: '',
      secret: '',
      passphrase: '',
      chainlinkApiKey: '',
    });
    this.requireCredentials = false;
    this.marketFeed = new BinanceBeatFeed({
      WebSocketImpl: this.WebSocket,
      now: this.now,
    });
    this.latestBinanceTick = null;
  }

  start() {
    this.closed = false;
    this.marketFeed.start();
  }

  stop() {
    this.marketFeed.stop();
    super.stop();
  }

  async refreshHistory() {
    await super.refreshHistory();
    this.mergeWebSocketTicks();
  }

  mergeWebSocketTicks() {
    const now = this.now();
    const cutoff = now - HISTORY_WINDOW_MS;
    const latest = this.marketFeed.ticks
      .filter(tick => Number.isFinite(tick.timestamp)
        && tick.timestamp >= cutoff && tick.timestamp <= now + 1000)
      .reduce((best, tick) => !best || tick.timestamp > best.timestamp ? tick : best, null);
    this.latestBinanceTick = latest;

    const bySecond = new Map(this.binance
      .filter(point => point.at >= cutoff && point.at <= now)
      .map(point => [Math.floor(point.at / 1000) * 1000, {
        at: Math.floor(point.at / 1000) * 1000,
        price: point.price,
      }]));
    for (const tick of this.marketFeed.ticks) {
      if (!Number.isFinite(tick.timestamp) || tick.timestamp < cutoff || tick.timestamp > now + 1000) continue;
      const at = Math.floor(tick.timestamp / 1000) * 1000;
      bySecond.set(at, { at, price: tick.price });
    }
    this.binance = [...bySecond.values()]
      .filter(point => point.at <= now)
      .sort((a, b) => a.at - b.at)
      .slice(-650);
  }

  evaluate(market) {
    this.mergeWebSocketTicks();
    const tick = this.latestBinanceTick;
    if (this.marketFeed.status !== 'CONNECTED' || !tick || this.now() - tick.timestamp > 3000
      || tick.timestamp > this.now() + 1000) {
      return {
        status: 'WAITING',
        reason: this.marketFeed.error || 'Waiting for a fresh Binance BTC aggregate-trade WebSocket tick.',
      };
    }
    return probabilityModel({
      now: this.now(),
      end: market.end,
      beatPrice: this.reference?.start === market.start ? this.reference.price : null,
      binance: this.binance,
      chainlink: [],
    });
  }

  snapshot() {
    return {
      source: 'Binance BTCUSDT aggregate-trade WebSocket',
      binance: {
        status: this.marketFeed.status,
        samples: this.binance.length,
        latest: this.latestBinanceTick
          ? { at: this.latestBinanceTick.timestamp, price: this.latestBinanceTick.price }
          : null,
        error: this.marketFeed.error || this.historyError,
      },
      reference: this.reference,
      referenceError: this.referenceError,
      historyError: this.historyError,
    };
  }
}

module.exports = BinanceProbabilityFeed;
