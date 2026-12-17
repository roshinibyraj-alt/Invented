'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BinanceProbabilityFeed = require('../binance-probability-feed');

const NOW = 1_800_000_000_000;

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.readyState = 1;
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type, callback) {
    (this.listeners[type] ||= []).push(callback);
  }
  emit(type, data = {}) {
    for (const callback of this.listeners[type] || []) callback(data);
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

function makeFeed(extra = {}) {
  FakeWebSocket.instances = [];
  return new BinanceProbabilityFeed({
    now: () => NOW,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async () => ({ ok: true, json: async () => [] }),
    ...extra,
  });
}

test('uses public Binance aggregate-trade WebSocket and does not require Polymarket or Chainlink API keys', () => {
  const feed = makeFeed();
  feed.start();
  const socket = FakeWebSocket.instances[0];
  assert.match(socket.url, /data-stream\.binance\.vision\/ws\/btcusdt@aggTrade/);
  socket.emit('open');
  socket.emit('message', { data: JSON.stringify({ e: 'aggTrade', p: '90001.25', T: NOW - 100 }) });
  feed.mergeWebSocketTicks();
  assert.equal(feed.requireCredentials, false);
  assert.equal(feed.marketFeed.status, 'CONNECTED');
  assert.equal(feed.latestBinanceTick.price, 90001.25);
  assert.equal(feed.snapshot().binance.status, 'CONNECTED');
  feed.stop();
});

test('merges live Binance ticks into one-second history buckets', () => {
  const feed = makeFeed();
  feed.binance = Array.from({ length: 650 }, (_, i) => ({
    at: NOW - (650 - i) * 1000,
    price: 90000 + i,
  }));
  feed.marketFeed.status = 'CONNECTED';
  feed.marketFeed.ticks = [
    { timestamp: NOW - 1500, price: 90000.5 },
    { timestamp: NOW - 200, price: 90001.5 },
  ];
  feed.mergeWebSocketTicks();
  const liveBucket = feed.binance.find(point => point.at === NOW - 1000);
  assert.equal(liveBucket.price, 90001.5);
  assert.equal(feed.latestBinanceTick.timestamp, NOW - 200);
  assert.ok(feed.binance.length <= 650);
  feed.stop();
});

test('waits rather than forecasting from a disconnected, stale, or future Binance tick', () => {
  const feed = makeFeed();
  feed.reference = { start: NOW - 100_000, price: 90000 };
  feed.marketFeed.status = 'CONNECTED';
  feed.marketFeed.ticks = [{ timestamp: NOW - 4000, price: 90000 }];
  assert.match(feed.evaluate({ start: NOW - 100_000, end: NOW + 200_000 }).reason, /fresh Binance/);

  feed.marketFeed.ticks = [{ timestamp: NOW + 2000, price: 90000 }];
  assert.match(feed.evaluate({ start: NOW - 100_000, end: NOW + 200_000 }).reason, /fresh Binance/);

  feed.marketFeed.status = 'DISCONNECTED';
  feed.marketFeed.ticks = [{ timestamp: NOW - 100, price: 90000 }];
  assert.match(feed.evaluate({ start: NOW - 100_000, end: NOW + 200_000 }).reason, /Binance/);
  feed.stop();
});

test('refreshes public Binance history even when credential-based feeds are unavailable', async () => {
  let requests = 0;
  const feed = makeFeed({
    fetchImpl: async url => {
      requests += 1;
      assert.match(String(url), /data-api\.binance\.vision/);
      return { ok: true, json: async () => [] };
    },
  });
  await feed.refreshHistory();
  assert.equal(requests, 1);
  feed.stop();
});
