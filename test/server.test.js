'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const startServer = require('../server');

test('state endpoint returns the current strategy with no cache', async t => {
  const expected = { mode: 'DEMO ONLY', strategy: { id: 'btc-5m-combined-orderflow-accumulation' } };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state?ts=123`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('dashboard state route serves the same live strategy snapshot', async t => {
  const expected = { mode: 'DEMO ONLY', strategy: { id: 'btc-5m-combined-orderflow-accumulation' } };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/strategy/state`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('health endpoint reports the demo service without secrets', async t => {
  const server = startServer({ snapshot: () => ({ mode: 'DEMO ONLY', status: 'scanning', now: 123 }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, mode: 'DEMO ONLY', status: 'scanning', now: 123 });
});

test('health endpoint reports strategy errors as unhealthy', async t => {
  const server = startServer({ snapshot: () => ({ status: 'ERROR', now: 123 }) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, status: 'ERROR', now: 123 });
});

test('dashboard serves the first-triggered-side price-recovery paper strategy', async t => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /Two-step first-triggered-side recovery ladder/i);
  assert.match(html, /dip below \$0\.40.*first 200-share trigger at ≥ \$0\.55/i);
  assert.match(html, /separate 400-share add-on at ≥ \$0\.70/i);
  assert.match(html, /600 first-stage shares plus 1,200 add-on shares/i);
  assert.match(html, /Both UP and DOWN sides monitor Polymarket asks/i);
  assert.match(html, /200 shares/i);
  assert.match(html, /Entries stay open until market resolution/i);
  assert.match(html, /best ask/i);
  assert.match(html, /First recovery trigger locks one side/i);
  assert.match(html, /sweeps remaining visible ask depth/i);
  assert.match(html, /all-or-none/i);
  assert.match(html, /official market resolution/i);
  assert.match(html, /Five-minute window results/i);
  assert.match(html, /Combined net/i);
  assert.match(html, /Entry time/i);
  assert.match(html, /5-minute window/i);
  assert.match(html, /Resolved at/i);
  assert.doesNotMatch(html, /Binance BTCUSDT|candle gate|doji/i);
  assert.doesNotMatch(html, /wick|strictly below \$0\.50/i);
  assert.match(html, /color-scheme:\s*dark/i);
  assert.match(html, /viewport/);
  assert.match(html, /paper only/i);
});

test('unknown dashboard paths still return 404', async t => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
