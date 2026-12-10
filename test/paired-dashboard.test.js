'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/paired-dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'dashboard script should exist');

function renderDashboard(state) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          textContent: '',
          className: '',
          innerHTML: '',
          attributes: {},
          setAttribute(name, value) { this.attributes[name] = String(value); },
        });
      }
      return elements.get(id);
    },
  };
  const context = {
    document,
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
    console,
  };
  vm.runInNewContext(script, context);
  return new Promise((resolve) => setImmediate(() => resolve(elements)));
}

test('equity chart skips null samples and computes drawdown from real values', async () => {
  const elements = await renderDashboard({
    now: 4_000,
    mode: 'PAPER',
    status: 'RUNNING',
    account: {
      equity: 900,
      cash: 800,
      realizedPnl: -100,
      positions: [],
      history: [],
      equityCurve: [
        { at: 1_000, equity: 1_000 },
        { at: 2_000, equity: null },
        { at: 3_000, equity: 950 },
      ],
    },
    currentWindow: { quotes: {}, postOpenStrategy: null },
  });
  const line = elements.get('equityLine').attributes.d;
  assert.match(line, /^M /);
  assert.doesNotMatch(line, /NaN|Infinity/);
  assert.equal(elements.get('curveSamples').textContent, '3 points');
  assert.match(elements.get('maxDrawdown').textContent, /^\$100\.00/);
  assert.equal(elements.get('currentDrawdown').textContent, '$100.00');
  assert.match(elements.get('curveFoot').textContent, /Skipped 1 samples with missing equity/);
  assert.match(elements.get('curveFoot').textContent, /never plotted as \$0/);
});

test('equity chart clears stale paths when there are no valid samples', async () => {
  const elements = await renderDashboard({
    now: 4_000,
    mode: 'PAPER',
    status: 'RUNNING',
    account: {
      equity: null,
      cash: 5_000,
      realizedPnl: 0,
      positions: [],
      history: [],
      equityCurve: [{ at: 1_000, equity: null }],
    },
    currentWindow: { quotes: {}, postOpenStrategy: null },
  });
  assert.equal(elements.get('equityLine').attributes.d, '');
  assert.equal(elements.get('curveSamples').textContent, 'No samples');
  assert.equal(elements.get('curveCurrent').textContent, '$5,000.00');
  assert.equal(elements.get('maxDrawdown').textContent, '—');
});
