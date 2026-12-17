'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProbabilityFeed = require('../probability-feed');
const ChainlinkOnlyProbabilityFeed = require('../chainlink-only-probability-feed');

const NOW = 1_800_000_000_000;

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.listeners = {};
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, callback) {
    (this.listeners[type] ||= []).push(callback);
  }

  emit(type, data) {
    for (const callback of this.listeners[type] || []) {
      callback(type === 'message' ? { data: JSON.stringify(data) } : {});
    }
  }

  send(value) {
    this.sent.push(JSON.parse(value));
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

function feedOptions(extra = {}) {
  return {
    now: () => NOW,
    WebSocketImpl: FakeWebSocket,
    apiKey: 'test-api-key',
    secret: 'test-secret',
    passphrase: 'test-passphrase',
    chainlinkApiKey: 'test-chainlink-key',
    ...extra,
  };
}

test('PolyBolt credentials are required before the time-value feed connects', () => {
  FakeWebSocket.instances = [];
  const feed = new ProbabilityFeed(feedOptions({
    apiKey: '',
    secret: '',
    passphrase: '',
    chainlinkApiKey: '',
  }));
  feed.start();

  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(feed.snapshot().chainlink.status, 'AUTH_REQUIRED');
  assert.match(feed.evaluate({ end: NOW + 300_000 }).reason, /credentials.*Chainlink Data Streams/i);
  feed.stop();
});

test('Chainlink-only feed blocks without credentials and never contacts Binance history', async () => {
  FakeWebSocket.instances = [];
  let requests = 0;
  const feed = new ChainlinkOnlyProbabilityFeed(feedOptions({
    apiKey: '',
    secret: '',
    passphrase: '',
    chainlinkApiKey: '',
    fetchImpl: async () => { requests += 1; throw new Error('unexpected network request'); },
  }));
  feed.start();
  await feed.refreshHistory();

  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(requests, 0);
  assert.equal(feed.snapshot().chainlink.status, 'AUTH_REQUIRED');
  assert.equal(feed.snapshot().binance.status, 'DISABLED');
  assert.equal(feed.snapshot().fallbackDisabled, true);
  assert.match(feed.evaluate({ end: NOW + 300_000 }).reason, /Chainlink Data Streams credentials.*Binance fallback is disabled/);
  feed.stop();
});

test('Chainlink-only feed forecasts from Chainlink history and never reads Binance data', async () => {
  let requests = 0;
  const feed = new ChainlinkOnlyProbabilityFeed(feedOptions({
    fetchImpl: async () => { requests += 1; throw new Error('unexpected Binance request'); },
  }));
  const start = NOW - 100_000;
  feed.reference = { start, price: 90000 };
  feed.chainlink = Array.from({ length: 650 }, (_, index) => ({
    at: NOW - (649 - index) * 1000,
    price: 90000 + index * 0.02,
  }));
  feed.binance = Array.from({ length: 650 }, (_, index) => ({
    at: NOW - (649 - index) * 1000,
    price: 110000 - index,
  }));
  await feed.refreshHistory();
  const result = feed.evaluate({ start, end: NOW + 100_000 });

  assert.equal(requests, 0);
  assert.equal(result.status, 'READY');
  assert.equal(result.priceSource, 'CHAINLINK_DATA_STREAMS_ONLY');
  assert.equal(result.spot, feed.chainlink.at(-1).price);
  assert.equal(feed.snapshot().binance.status, 'DISABLED');
  feed.stop();
});

test('missing PolyBolt credentials stop unnecessary Binance history downloads while waiting', async () => {
  let requests = 0;
  const feed = new ProbabilityFeed(feedOptions({
    apiKey: '',
    secret: '',
    passphrase: '',
    chainlinkApiKey: '',
    fetchImpl: async () => { requests += 1; throw new Error('must not fetch without the required feed'); },
  }));
  feed.start();
  await feed.refreshHistory();
  assert.equal(requests, 0);
  assert.equal(feed.snapshot().chainlink.status, 'AUTH_REQUIRED');
  feed.stop();
});

test('PolyBolt authenticates first, then subscribes to the Chainlink BTC price provider', () => {
  FakeWebSocket.instances = [];
  const feed = new ProbabilityFeed(feedOptions());
  feed.start();
  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.url, 'wss://ws-live-v2.polymarket.com/ws');
  ws.emit('open');
  assert.deepEqual(ws.sent[0], {
    op: 'auth',
    rid: 'btc-price-auth',
    auth: { apiKey: 'test-api-key', secret: 'test-secret', passphrase: 'test-passphrase' },
    chainlink_api_key: 'test-chainlink-key',
  });

  ws.emit('message', { op: 'authed', rid: 'btc-price-auth' });
  assert.equal(feed.snapshot().chainlink.authenticated, true);
  assert.deepEqual(ws.sent[1], {
    op: 'subscribe',
    rid: 'btc-price-subscribe',
    subscriptions: [{
      channel: 'price.crypto',
      filter: { symbol: 'btcusd', provider: 'chainlink' },
    }],
  });
  ws.emit('message', { op: 'subscribed', rid: 'btc-price-subscribe', channel: 'price.crypto', provider: 'chainlink' });
  assert.equal(feed.snapshot().chainlink.subscribed, true);
  clearInterval(feed.ping);
  feed.stop();
});

test('PolyBolt snapshots and updates retain full-accuracy Chainlink values and reject fallback providers', () => {
  FakeWebSocket.instances = [];
  const feed = new ProbabilityFeed(feedOptions());
  feed.start();
  const ws = FakeWebSocket.instances[0];
  ws.emit('open');
  ws.emit('message', { op: 'authed', rid: 'btc-price-auth' });
  ws.emit('message', { op: 'subscribed', rid: 'btc-price-subscribe', channel: 'price.crypto', provider: 'chainlink' });
  ws.emit('message', {
    v: 1, channel: 'price.crypto', ts: NOW - 1000, snapshot: true,
    payload: {
      symbol: 'btcusd', source: 'chainlink',
      data: [{ timestamp: NOW - 1000, value: 90000, full_accuracy_value: '90000.12345678' }],
    },
  });
  ws.emit('message', {
    v: 1, channel: 'price.crypto', ts: NOW, seq: 2,
    payload: { symbol: 'btcusd', source: 'chainlink', timestamp: NOW, value: 90001 },
  });
  assert.deepEqual(feed.chainlink, [
    { at: NOW - 1000, price: 90000.12345678 },
    { at: NOW, price: 90001 },
  ]);
  assert.equal(feed.snapshot().chainlink.status, 'READY');

  const fallback = new ProbabilityFeed(feedOptions());
  fallback.start();
  const fallbackSocket = FakeWebSocket.instances[1];
  fallbackSocket.emit('open');
  fallbackSocket.emit('message', { op: 'authed', rid: 'btc-price-auth' });
  fallbackSocket.emit('message', {
    op: 'subscribed', rid: 'btc-price-subscribe', channel: 'price.crypto', provider: 'binance',
  });
  assert.equal(fallback.snapshot().chainlink.status, 'PROVIDER_MISMATCH');
  assert.equal(fallback.chainlink.length, 0);
  clearInterval(feed.ping);
  clearInterval(fallback.ping);
  feed.stop();
  fallback.stop();
});
