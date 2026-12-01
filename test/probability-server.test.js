'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const Bot = require('../rotating-box-bot');
const startServer = require('../server');

test('root serves the rotating-box state, health endpoint and mobile black dashboard', async t => {
  const bot = new Bot({ now: () => 1_700_000_000_000 });
  bot.status = 'RUNNING';
  const server = startServer(bot, 0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${url}/api/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, 'PAPER');
  const state = await (await fetch(`${url}/api/state`)).json();
  assert.equal(state.strategy.id, Bot.STRATEGY.id);
  assert.deepEqual(state.strategy.entryPrices, { UP: 0.70, DOWN: 0.30 });
  assert.equal(state.strategy.maxEntriesPerWindow, 1);
  assert.equal(state.boxes.UP.baseShares, 100);
  assert.equal(state.boxes.DOWN.baseShares, 100);

  const html = await (await fetch(url)).text();
  assert.match(html, /Rotating boxes/);
  assert.match(html, /color-scheme:\s*dark/);
  assert.match(html, /viewport/);
  assert.match(html, /UP box/);
  assert.match(html, /DOWN box/);
  assert.match(html, /profit transfers/i);
  assert.doesNotMatch(html, /Williams fractal|btcChart|synthetic \$1\/share/i);

  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      innerHTML: '', textContent: '', style: {}, clientWidth: 390,
      value: '', setAttribute() {}, addEventListener() {},
    });
    return nodes.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: node },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval() {},
    Date, console,
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(node('up-budget').textContent, /\$70\.00/);
  assert.match(node('down-budget').textContent, /\$30\.00/);
  assert.match(node('cash').textContent, /\$1,?500\.00/);
  assert.match(node('decision').innerHTML, /Discovering current market/);

  bot.status = 'ERROR';
  assert.equal((await fetch(`${url}/api/healthz`)).status, 503);
});
