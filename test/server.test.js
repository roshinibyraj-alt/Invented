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

test('history export stays disabled unless configured with a secret', async t => {
  let exportCalls = 0;
  const server = startServer({ exportPaperHistory: () => { exportCalls += 1; return {}; } }, 0, {
    historyExportToken: '',
  });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/history-export`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'history_export_disabled' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(exportCalls, 0);
});

test('history export requires a bearer token and returns paginated no-cache data', async t => {
  const token = 'test-only-history-export-token';
  const all = Array.from({ length: 101 }, (_, index) => ({ id: `trade-${index}` }));
  const calls = [];
  const server = startServer({
    exportPaperHistory: ({ offset, limit }) => {
      calls.push({ offset, limit });
      const history = all.slice(offset, offset + limit);
      const nextOffset = offset + history.length < all.length ? offset + history.length : null;
      return {
        offset,
        limit,
        totalClosed: all.length,
        returnedClosed: history.length,
        hasMore: nextOffset != null,
        nextOffset,
        history,
      };
    },
  }, 0, { historyExportToken: token });
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/history-export`;

  const missing = await fetch(url);
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error, 'unauthorized');
  assert.equal(calls.length, 0);

  const queryToken = await fetch(`${url}?offset=100&limit=10&token=${encodeURIComponent(token)}`);
  assert.equal(queryToken.status, 401);
  assert.equal(calls.length, 0);

  const invalidPage = await fetch(`${url}?offset=-1`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(invalidPage.status, 400);
  assert.equal(calls.length, 0);

  const response = await fetch(`${url}?offset=100&limit=10`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(await response.json(), {
    offset: 100,
    limit: 10,
    totalClosed: 101,
    returnedClosed: 1,
    hasMore: false,
    nextOffset: null,
    history: [{ id: 'trade-100' }],
  });
  assert.deepEqual(calls, [{ offset: 100, limit: 10 }]);
});

test('root and paired routes serve the 15-minute candle-pattern strategy dashboard', async t => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base);
  const html = await response.text();
  const paired = await (await fetch(`${base}/paired`)).text();
  assert.equal(response.status, 200);
  assert.equal(html, paired);
  assert.match(html, /BTC 5-minute · 15m Candle Pattern/i);
  assert.match(html, /Previous 15-minute candle/i);
  assert.match(html, /Green → DOWN 100, UP 100, UP 200\. Red → UP 100, DOWN 100, DOWN 200/i);
  assert.match(html, /strictly below \$0\.50/i);
  assert.match(html, /conservative model value is above ask plus taker fee/i);
  assert.match(html, /One buy per 5-minute window/i);
  assert.match(html, /Windows one and two use 100 shares; window three uses 200/i);
  assert.match(html, /hold to official resolution/i);
  assert.match(html, /no intra-window take-profit, stop-loss or recovery/i);
  assert.match(html, /PAPER ONLY/i);
  assert.doesNotMatch(html, /Two-Stop Shadow Gate|two stops in one window|recovery flip|0\.70–0\.73/i);
  assert.match(html, /official resolution/i);
  assert.doesNotMatch(html, /Wick|SHADOW MODE/i);
  assert.match(html, /color-scheme:\s*dark/i);
  assert.match(html, /viewport/);
  assert.match(html, /paper only/i);
  assert.doesNotMatch(html, /Shadow test|SHADOW ONLY|shadowCutoffComparison|triggerPriceShadow/i);
  assert.ok(html.indexOf('<h2>Previous 15-minute candle</h2>') < html.indexOf('<h2>Current BTC 5-minute window</h2>'));
  assert.ok(html.indexOf('<h2>Current BTC 5-minute window</h2>') < html.indexOf('<h2>Paper equity curve</h2>'));
});

test('unknown dashboard paths still return 404', async t => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
