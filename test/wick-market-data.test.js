'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const marketData = require('../wick-market-data');

test('Binance candle loader requests the five-minute window and filters unfinished candles', async () => {
  const start = 1_800_000_000_000;
  const rows = Array.from({ length: 6 }, (_, index) => {
    const openTime = start - (6 - index) * 300000;
    return [openTime, '100', '102', '99', '101', '250', openTime + 299999];
  });
  rows[5] = [start, '101', '103', '100', '102', '300', start + 299999];
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async url => {
    requestedUrl = new URL(url);
    return { ok: true, json: async () => rows };
  };
  try {
    const candles = await marketData.getBinanceCandles('BTC', start, 5);
    assert.equal(requestedUrl.hostname, 'data-api.binance.vision');
    assert.equal(requestedUrl.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(requestedUrl.searchParams.get('interval'), '5m');
    assert.equal(requestedUrl.searchParams.get('endTime'), String(start - 1));
    assert.equal(candles.length, 5);
    assert.ok(candles.every(candle => candle.closeTime < start));
  } finally {
    global.fetch = originalFetch;
  }
});

test('Binance candle loader rejects unsupported assets', async () => {
  await assert.rejects(marketData.getBinanceCandles('SOL', 1_800_000_000_000, 5), /Unsupported candle asset/);
});

test('first-280-second Binance stats enforce complete one-second coverage and aggregate range/volume', async () => {
  const start = 1_800_000_000_000;
  const rows = Array.from({ length: 280 }, (_, index) => [
    start + index * 1000, '100000', '100010', '100000', '100005', '0.25',
    start + index * 1000 + 999,
  ]);
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async url => {
    requestedUrl = new URL(url);
    return { ok: true, json: async () => rows };
  };
  try {
    const stats = await marketData.getBinanceWindowStats(start, 280_000);
    assert.equal(requestedUrl.searchParams.get('interval'), '1s');
    assert.equal(requestedUrl.searchParams.get('startTime'), String(start));
    assert.equal(requestedUrl.searchParams.get('endTime'), String(start + 280_000 - 1));
    assert.equal(stats.range, 10);
    assert.equal(stats.volume, 70);
    assert.equal(stats.sampleCount, 280);
  } finally {
    global.fetch = originalFetch;
  }
});

test('official BTC opening reference requires the market’s Chainlink TWAP rules', async () => {
  const start = 1_800_000_000_000;
  const end = start + 300_000;
  const market = {
    start, end,
    raw: { description: 'Resolution uses Chainlink BTC/USD TWAP.', resolutionSource: 'Chainlink 60s stream' },
  };
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async url => {
    requestedUrl = new URL(url);
    return { ok: true, json: async () => ({
      openPrice: '100000', timestamp: start + 280_000, completed: false, incomplete: true,
    }) };
  };
  try {
    const reference = await marketData.getBtcPriceToBeat(market, start + 280_000);
    assert.equal(requestedUrl.hostname, 'polymarket.com');
    assert.equal(requestedUrl.pathname, '/api/crypto/crypto-price');
    assert.equal(requestedUrl.searchParams.get('variant'), 'fiveminute');
    assert.equal(reference.price, 100000);
    assert.equal(reference.referenceTimestamp, start);
    assert.equal(reference.source, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  } finally {
    global.fetch = originalFetch;
  }
  await assert.rejects(
    marketData.getBtcPriceToBeat({ ...market, raw: { description: 'Other oracle', resolutionSource: 'unknown' } }, start + 280_000),
    /expected Chainlink 60-second TWAP/i,
  );
});

test('Gamma market loader supports all four requested assets and maps UP/DOWN tokens', async () => {
  const start = 1_800_000_000_000;
  const originalFetch = global.fetch;
  let requestedSlug = null;
  global.fetch = async url => {
    requestedSlug = new URL(url).searchParams.get('slug');
    return {
      ok: true,
      json: async () => [{
        id: 'market-id',
        question: 'Asset Up or Down',
        outcomes: '["Up","Down"]',
        clobTokenIds: '["up-token","down-token"]',
      }],
    };
  };
  try {
    for (const asset of ['BTC', 'ETH', 'SOL', 'DOGE']) {
      const market = await marketData.getAssetMarket(asset, start, 300_000);
      assert.equal(requestedSlug, `${asset.toLowerCase()}-updown-5m-${Math.floor(start / 1000)}`);
      assert.equal(market.asset, asset);
      assert.deepEqual(market.tokens, { UP: 'up-token', DOWN: 'down-token' });
    }
  } finally {
    global.fetch = originalFetch;
  }
});
