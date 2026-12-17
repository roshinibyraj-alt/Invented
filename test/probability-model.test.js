'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { probabilityModel } = require('../probability-model');

const NOW = 1_800_000_000_000;

function history({ endAt = NOW, base = 90000, drift = 0 } = {}) {
  return Array.from({ length: 650 }, (_, i) => ({
    at: endAt - (649 - i) * 1000,
    price: base + i * drift,
  }));
}

test('Binance-only input forecasts with wider settlement-basis uncertainty and explicit labeling', () => {
  const binance = history({ drift: 0.02 });
  const result = probabilityModel({
    now: NOW,
    end: NOW + 100_000,
    beatPrice: 90000,
    binance,
    chainlink: [],
  });
  assert.equal(result.status, 'READY');
  assert.equal(result.priceSource, 'BINANCE_BTCUSDT_AGGTRADE_WS');
  assert.match(result.settlementBasis, /approximates, but is not, the Chainlink settlement TWAP/);
  assert.ok(result.basisUncertaintyUsd >= 9);
  assert.ok(result.lowerUp <= result.up);
  assert.ok(result.lowerDown <= result.down);
});

test('Binance-only estimate fails closed for absent opening price, stale history, or incomplete coverage', () => {
  const binance = history();
  assert.match(probabilityModel({
    now: NOW, end: NOW + 100_000, beatPrice: null, binance, chainlink: [],
  }).reason, /official price-to-beat/);

  const stale = history({ endAt: NOW - 11_000 });
  assert.match(probabilityModel({
    now: NOW, end: NOW + 100_000, beatPrice: 90000, binance: stale, chainlink: [],
  }).reason, /fresh one-second BTC history/);

  const short = history().slice(-500);
  assert.match(probabilityModel({
    now: NOW, end: NOW + 100_000, beatPrice: 90000, binance: short, chainlink: [],
  }).reason, /ten minutes/);
});

test('Chainlink input retains explicit source and aligned-feed basis treatment', () => {
  const binance = history();
  const chainlink = Array.from({ length: 65 }, (_, i) => ({
    at: NOW - 64_000 + i * 1000,
    price: 90000 + i * 0.01,
  }));
  const result = probabilityModel({
    now: NOW, end: NOW + 100_000, beatPrice: 90000, binance, chainlink,
  });
  assert.equal(result.status, 'READY');
  assert.equal(result.priceSource, 'CHAINLINK');
  assert.match(result.settlementBasis, /Chainlink spot average/);
});

test('Chainlink-only mode uses its own history and never falls back to Binance', () => {
  const chainlink = history({ base: 90000, drift: 0.02 });
  const result = probabilityModel({
    now: NOW,
    end: NOW + 100_000,
    beatPrice: 90000,
    binance: history({ base: 110000, drift: -1 }),
    chainlink,
    chainlinkOnly: true,
  });

  assert.equal(result.status, 'READY');
  assert.equal(result.priceSource, 'CHAINLINK_DATA_STREAMS_ONLY');
  assert.equal(result.spot, chainlink.at(-1).price);
  assert.equal(result.basisUsd, 0);
  assert.match(result.settlementBasis, /use only the Chainlink Data Streams/);
});

test('Chainlink-only mode waits for Chainlink history even when Binance history exists', () => {
  const result = probabilityModel({
    now: NOW,
    end: NOW + 100_000,
    beatPrice: 90000,
    binance: history(),
    chainlink: [],
    chainlinkOnly: true,
  });

  assert.equal(result.status, 'WAITING');
  assert.match(result.reason, /Chainlink BTC\/USD history; Binance fallback is disabled/);
});
