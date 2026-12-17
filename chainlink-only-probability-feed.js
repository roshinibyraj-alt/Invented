'use strict';

const ProbabilityFeed = require('./probability-feed');
const { probabilityModel } = require('./probability-model');

const HISTORY_WINDOW_MS = 650_000;

class ChainlinkOnlyProbabilityFeed extends ProbabilityFeed {
  async refreshHistory() {
    const cutoff = this.now() - HISTORY_WINDOW_MS;
    this.chainlink = this.chainlink
      .filter((point) => Number.isFinite(point.at)
        && point.at >= cutoff && point.at <= this.now()
        && Number.isFinite(point.price) && point.price > 0)
      .sort((a, b) => a.at - b.at)
      .slice(-650);
  }

  evaluate(market) {
    if (this.requireCredentials && !this.hasCredentials) {
      return {
        status: 'WAITING',
        reason: 'Waiting for Polymarket Chainlink Data Streams credentials; Binance fallback is disabled.',
      };
    }
    return probabilityModel({
      now: this.now(),
      end: market.end,
      beatPrice: this.reference?.start === market.start ? this.reference.price : null,
      chainlink: this.chainlink,
      chainlinkOnly: true,
    });
  }

  snapshot() {
    const state = super.snapshot();
    return {
      ...state,
      source: 'Polymarket Chainlink Data Streams',
      chainlinkOnly: true,
      fallbackDisabled: true,
      chainlink: {
        ...state.chainlink,
        samples: this.chainlink.length,
      },
      binance: {
        status: 'DISABLED',
        samples: 0,
        latest: null,
        error: null,
      },
    };
  }
}

module.exports = ChainlinkOnlyProbabilityFeed;
