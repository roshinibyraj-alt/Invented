'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ProbabilityBot, STRATEGY } = require('../probability-bot');
const { quote } = require('../calibrated-bot');
const { restoreOrResetLedger } = require('../index');

const START = 1_750_000_000_000;

function fixture({ cash = 1500 } = {}) {
  let now = START;
  const market = {
    id: 'btc-5m-test', slug: 'btc-updown-5m-test', title: 'BTC Up or Down',
    start: START, end: START + 300_000, tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false, raw: {},
  };
  const data = {
    getBtcMarket: async () => market,
    getBook: async () => ({}),
    getMarket: async id => String(id) === String(market.id) ? market : null,
    resolvedWinner: m => m.resolvedWinner || null,
  };
  const feed = {
    evaluate: () => ({ status: 'WAITING', reason: 'Passive comparator unavailable' }),
    snapshot: () => ({ chainlink: {}, binance: {}, reference: null }),
    refreshHistory: async () => {},
    refreshReference: async () => {},
    start() {},
    stop() {},
  };
  const bot = new ProbabilityBot({ marketData: data, feed, now: () => now });
  bot.accounts['5m'].cash = cash;
  const r = bot.records['5m'];
  r.market = market;

  function setBooks({
    upAsk = .39, downAsk = .61, upBid = upAsk - .01, downBid = downAsk - .01,
    upDepth = 1000, downDepth = 1000, upAsks, downAsks, exchangeAgeMs = 0,
  } = {}) {
    const book = (side, ask, bid, depth, asks) => quote({
      asset_id: market.tokens[side],
      timestamp: now - exchangeAgeMs,
      bids: [{ price: String(bid), size: '1000' }],
      asks: asks || [{ price: String(ask), size: String(depth) }],
    }, market, side, now);
    r.quotes.UP = book('UP', upAsk, upBid, upDepth, upAsks);
    r.quotes.DOWN = book('DOWN', downAsk, downBid, downDepth, downAsks);
  }
  function at(second, options = {}) {
    now = START + second * 1000;
    setBooks(options);
    bot.consider('5m', now);
    return r.decision;
  }
  return { bot, data, market, r, a: bot.accounts['5m'], at, setBooks, now: () => now };
}

test('strategy metadata exposes the exact 14-slot paper schedule', () => {
  assert.equal(STRATEGY.id, 'invented-btc5m-timed-threshold-v4');
  assert.equal(STRATEGY.targetShares, 50);
  assert.equal(STRATEGY.cheapThreshold, .40);
  assert.equal(STRATEGY.expensiveThreshold, .50);
  assert.equal(STRATEGY.maxEntriesPerWindow, 14);
  assert.equal(STRATEGY.entriesPaused, false);
});

test('cheap phase buys exactly 50 below 40 cents even while the research model is unavailable', () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  assert.equal(f.a.positions.length, 1);
  assert.equal(f.a.positions[0].side, 'UP');
  assert.equal(f.a.positions[0].shares, 50);
  assert.equal(f.a.positions[0].scheduledPhase, 'cheap');
  assert.equal(f.a.positions[0].scheduledSecond, 0);
  assert.match(f.r.decision.reason, /exactly 50/);
});

test('cheap threshold is strict, applies to every fill, and each slot is attempted only once', () => {
  const exact = fixture();
  exact.at(0, { upAsk: .40, downAsk: .61 });
  assert.equal(exact.a.positions.length, 0);
  assert.equal(exact.bot.windowSchedules[String(START)].attempts['cheap-0'].status, 'SKIPPED');
  exact.at(5, { upAsk: .39, downAsk: .61 });
  assert.equal(exact.a.positions.length, 0);

  const levels = fixture();
  levels.at(0, { upAsk: .39, downAsk: .61,
    upAsks: [{ price: '.39', size: '49' }, { price: '.40', size: '1000' }] });
  assert.equal(levels.a.positions.length, 0, 'the .40 level cannot complete a cheap-side order');
});

test('expensive phase buys the same locked side only above 50 cents and when it is now higher', () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  f.at(105, { upAsk: .51, downAsk: .49 });
  assert.equal(f.a.positions.length, 2);
  assert.ok(f.a.positions.every(p => p.side === 'UP'));
  assert.equal(f.a.positions[0].scheduledPhase, 'expensive');
  assert.equal(f.a.positions[0].scheduledSecond, 105);

  const equality = fixture();
  equality.at(0, { upAsk: .39, downAsk: .61 });
  equality.at(105, { upAsk: .50, downAsk: .49 });
  assert.equal(equality.a.positions.length, 1);
  assert.equal(equality.bot.windowSchedules[String(START)].attempts['expensive-0'].status, 'SKIPPED');
});

test('schedule leaves the 90–105 gap, permits the 195-second slot, and stops after 195', () => {
  const gap = fixture();
  gap.at(100, { upAsk: .39, downAsk: .61 });
  assert.equal(gap.a.positions.length, 0);
  assert.match(gap.r.decision.reason, /90 to 105/);

  const final = fixture();
  final.at(0, { upAsk: .39, downAsk: .61 });
  final.at(195, { upAsk: .55, downAsk: .45 });
  assert.equal(final.a.positions.length, 2);
  assert.equal(final.a.positions[0].scheduledSecond, 195);
  final.at(196, { upAsk: .55, downAsk: .45 });
  assert.equal(final.a.positions.length, 2);
  assert.match(final.r.decision.reason, /ended after 195 seconds/);
});

test('slots support more than ten trades without the old percentage caps', () => {
  const f = fixture();
  for (const second of [0, 15, 30, 45, 60, 75, 90]) {
    f.at(second, { upAsk: .39, downAsk: .61 });
  }
  for (const second of [105, 120, 135, 150, 165, 180, 195]) {
    f.at(second, { upAsk: .55, downAsk: .45 });
  }
  assert.equal(f.a.positions.length, 14);
  assert.ok(f.a.positions.every(p => p.shares === 50));
  assert.ok(f.a.cash > 0);
});

test('fresh visible depth and available cash must cover all 50 shares', () => {
  const shallow = fixture();
  shallow.at(0, { upAsk: .39, downAsk: .61, upDepth: 49 });
  assert.equal(shallow.a.positions.length, 0);
  assert.match(shallow.r.decision.reason, /full 50-share order/);

  const lowCash = fixture({ cash: 10 });
  lowCash.at(0, { upAsk: .39, downAsk: .61 });
  assert.equal(lowCash.a.positions.length, 0);
  assert.match(lowCash.r.decision.reason, /available paper cash/);

  const stale = fixture();
  stale.at(0, { upAsk: .39, downAsk: .61, exchangeAgeMs: 4000 });
  assert.equal(stale.a.positions.length, 0);
  assert.match(stale.r.decision.reason, /fresh two-sided asks/);
});

test('positions never sell on model or price signals and settle only on official result', async () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  const p = f.a.positions[0];
  f.bot.managePosition(p, f.r, f.a, f.now(), {
    status: 'READY', up: .1, down: .9, uncertaintyMargin: .01,
  });
  assert.equal(p.shares, 50);
  assert.equal(p.status, 'OPEN');
  assert.equal(p.exitIntent, undefined);
  assert.equal(f.r.decision.action, 'HOLD');

  f.market.resolvedWinner = 'UP';
  await f.bot.settle(START + 300_001);
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.a.history[0].status, 'RESOLVED');
  assert.equal(f.a.history[0].winner, 'UP');
  assert.equal(f.a.history[0].payout, 50);
});

test('restart restores processed slots and does not duplicate a scheduled fill', async () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  let saved;
  f.bot.ledgerStore = { save: async value => { saved = value; } };
  await f.bot.flushLedger();

  const g = fixture();
  g.bot.restoreLedger(saved);
  g.at(1, { upAsk: .39, downAsk: .61 });
  assert.equal(g.bot.accounts['5m'].positions.length, 1);
  assert.equal(g.bot.windowSchedules[String(START)].attempts['cheap-0'].status, 'FILLED');
});

test('migration to the timed strategy preserves old paper history without archiving or resetting', async () => {
  const f = fixture();
  const prior = {
    id: 'prior-close', side: 'UP', initialShares: 50, shares: 50,
    cost: 10, entryFees: 0, proceeds: 0, exitFees: 0, payout: 11,
    pnl: 1, feeRate: 0, feeExponent: 1, windowStart: START - 300_000,
    status: 'RESOLVED', winner: 'UP',
  };
  f.a.cash = 1501;
  f.a.history.push(prior);
  const oldLedger = { strategyId: 'invented-btc5m-profit-only-v3',
    accounts: f.bot.accounts, events: [], tradeSequence: 7 };
  let saved;
  f.bot.ledgerStore = { save: async value => { saved = value; } };
  assert.equal(await restoreOrResetLedger(f.bot, oldLedger, STRATEGY.id), 'migrated');
  assert.equal(f.a.cash, 1501);
  assert.equal(f.a.history.length, 1);
  assert.equal(saved.strategyId, STRATEGY.id);
  assert.equal(saved.accounts['5m'].history[0].id, 'prior-close');
});
