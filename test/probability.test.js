'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { probabilityModel } = require('../probability-model');
const Feed = require('../probability-feed');
const { ProbabilityBot, entryPlan, rankEntryCandidates, quote } = require('../probability-bot');
const { restoreOrResetLedger } = require('../index');
const Store = require('../paper-ledger-store');
const START = 1800000000000;
const near = (a, b, tolerance = 1e-5) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);
function movement(overrides = {}) {
  const now = START + 100000;
  const price = i => 60000 + 6 * Math.sin(i * .13) + 3 * Math.cos(i * .43);
  const binance = Array.from({ length: 600 }, (_, i) => ({ at: now - (599 - i) * 1000, price: price(i) }));
  const chainlink = binance.slice(-120).map(p => ({ ...p, price: p.price + 10 }));
  return { now, end: START + 300000, beatPrice: 60010, binance, chainlink, ...overrides };
}
function fixture() {
  let now = START + 10000;
  let model = { status: 'READY', up: .7, down: .3, lowerUp: .63, lowerDown: .23, uncertaintyMargin: .07 };
  const feed = { start() {}, stop() {}, async refreshHistory() {}, async refreshReference() {},
    evaluate: () => ({ ...model, at: now }), snapshot: () => ({}) };
  const data = { getMarket: async id => ({ id }), resolvedWinner: () => 'UP' };
  const bot = new ProbabilityBot({ now: () => now, feed, marketData: data }), r = bot.records['5m'], a = bot.accounts['5m'];
  r.market = { id: 'm', slug: 'btc-updown-5m-test', title: 'BTC', start: START, end: START + 300000,
    tokens: { UP: 'u', DOWN: 'd' }, feesEnabled: true, feeSchedule: { rate: .05, exponent: 1 } };
  function book(side = 'UP', ask = .4, bid = .39, size = 500, overrides = {}) {
    r.quotes[side] = quote({ asset_id: r.market.tokens[side], timestamp: now,
      asks: [{ price: ask, size }], bids: [{ price: bid, size }], ...overrides }, r.market, side, now);
  }
  const consider = () => bot.consider('5m', now);
  function enter(side = 'UP') { book(side); consider(); now += 1000; book(side); consider(); return a.positions[0]; }
  return { bot, r, a, book, consider, enter, feed, data, get now() { return now; },
    advance(ms = 1000) { now += ms; }, setModel(x) { model = { ...model, ...x }; } };
}
test('time-aware model returns complementary, bounded probabilities using 10 minutes of changes', () => {
  const s = probabilityModel(movement());
  assert.equal(s.status, 'READY'); near(s.up + s.down, 1);
  assert.ok(s.up >= .02 && s.up <= .98); assert.ok(s.lowerUp < s.up);
  assert.ok(s.samples >= 520); assert.equal(s.scenarios.length, 3);
  assert.match(s.settlementBasis, /proxy/); assert.equal(s.observedTwapSeconds, 0);
});
test('distance to beat and seconds remaining affect probability rather than just recent direction', () => {
  const x = movement(), spot = x.chainlink.at(-1).price;
  const below = probabilityModel({ ...x, beatPrice: spot - 10 });
  const above = probabilityModel({ ...x, beatPrice: spot + 10 });
  assert.ok(below.up > above.up);
  const early = probabilityModel({ ...x, beatPrice: spot - 3 });
  const late = probabilityModel({ ...x, end: x.now + 60000, beatPrice: spot - 3 });
  assert.notEqual(early.up.toFixed(3), late.up.toFixed(3));
});
test('model never uses future observations and refuses stale or missing aligned data', () => {
  const x = movement(), original = probabilityModel(x);
  const future = probabilityModel({ ...x, binance: [...x.binance, { at: x.now + 1000, price: 1000000 }],
    chainlink: [...x.chainlink, { at: x.now + 1000, price: 1 }] });
  near(future.up, original.up);
  for (const input of [{ beatPrice: null }, { chainlink: [] },
    { binance: x.binance.slice(-60) }, { now: x.now + 15000 }])
    assert.equal(probabilityModel({ ...x, ...input }).status, 'WAITING');
});
test('final-minute probability includes already-observed TWAP samples, not just the final spot', () => {
  const x = movement({ end: START + 130000 });
  const s = probabilityModel(x);
  assert.equal(s.status, 'READY'); assert.ok(s.observedTwapSeconds >= 29);
  const noHistory = probabilityModel({ ...x, chainlink: x.chainlink.slice(-20) });
  assert.equal(noHistory.status, 'WAITING');
});
test('large cross-feed dislocation increases uncertainty rather than creating a confident bargain', () => {
  const x = movement(), baseline = probabilityModel(x);
  x.chainlink[x.chainlink.length - 1].price += 200;
  const shocked = probabilityModel(x);
  assert.ok(shocked.basisUncertaintyUsd > baseline.basisUncertaintyUsd);
});
test('mean-reversion is an evidence-weighted scenario, not a guaranteed rebound', () => {
  const s = probabilityModel(movement());
  const reversion = s.scenarios.find(x => x.name === 'Mean reversion');
  assert.ok(reversion.weight >= .1 && reversion.weight <= .25);
  assert.ok(reversion.weight < .5); assert.ok(s.uncertaintyMargin >= .06);
});
test('entry plans include per-level fees and reject prices without conservative edge', () => {
  const f = { rate: .05, exponent: 1 };
  const p = entryPlan({ asks: [{ price: .4, size: 10 }, { price: .41, size: 100 }] }, 30, .63, f);
  near(p.shares, 50); assert.ok(p.fees > 0); assert.ok(p.conservativeEdge > .03);
  assert.equal(entryPlan({ asks: [{ price: .6, size: 100 }] }, 30, .63, f), null);
  assert.equal(entryPlan({ asks: [{ price: .4, size: 4 }] }, 30, .63, f), null);
  assert.equal(entryPlan({ asks: [{ price: .4, size: 100 }] }, 30, .63, { rate: NaN, exponent: 1 }), null);
  const consumed = entryPlan({ asks: [{ price: .4, size: 0 }, { price: .41, size: 100 }] }, 30, .63, f);
  near(consumed.shares, 50); near(consumed.entryPrice, .41);
});
test('paper sizing is up to 50 shares, at most 2% settled capital, with no recovery sizing', () => {
  const f = fixture(), p = f.enter();
  near(p.shares, 50); assert.ok(p.cost + p.entryFees <= 30);
  assert.equal(f.bot.snapshot().strategy.id, 'invented-btc5m-profit-only-v3');
  assert.equal(f.bot.snapshot().strategy.targetShares, 50);
  assert.equal(f.bot.snapshot().strategy.maxEntriesPerWindow, 20);
  assert.equal(f.bot.snapshot().strategy.cooldownSeconds, 5);
  assert.equal(f.bot.snapshot().strategy.modelExitHoldBidAbove, .80);
});
test('entry waits for later exchange book and uses actual new asks, not signal price', () => {
  const f = fixture(); f.book(); f.consider(); f.advance(); f.consider();
  assert.equal(f.a.positions.length, 0);
  f.book('UP', .45, .44); f.consider();
  near(f.a.positions[0].entryPrice, .45);
});
test('entry cancels if the edge vanishes during latency or inputs become unavailable', () => {
  const f = fixture(); f.book(); f.consider(); f.advance(); f.book('UP', .68, .67); f.consider();
  assert.equal(f.a.positions.length, 0); assert.equal(f.r.pending, null);
  f.book(); f.consider(); f.advance(); f.setModel({ status: 'WAITING', reason: 'stale' }); f.book(); f.consider();
  assert.equal(f.a.positions.length, 0); assert.equal(f.r.pending, null);
});
test('DOWN enters independently when it offers the better probability-price gap', () => {
  const f = fixture(); f.setModel({ up: .3, down: .7, lowerUp: .23, lowerDown: .63 });
  const p = f.enter('DOWN'); assert.equal(p.side, 'DOWN'); near(p.shares, 50);
});
test('either below-50% side buys on value after fees and uncertainty, not the favourite', () => {
  for (const side of ['UP', 'DOWN']) {
    const f = fixture(), other = side === 'UP' ? 'DOWN' : 'UP';
    f.setModel(side === 'UP' ? { up: .4, down: .6, lowerUp: .33, lowerDown: .53 }
      : { up: .6, down: .4, lowerUp: .53, lowerDown: .33 });
    for (let tick = 0; tick < 2; tick++) {
      f.book(side, .25, .24); f.book(other, .76, .75); f.consider(); f.advance();
    }
    const p = f.a.positions[0];
    assert.equal(p.side, side); near(p.entryProbability, .4); near(p.entryPrice, .25);
    assert.ok(p.conservativeEdge >= .03); assert.ok(p.fees > 0);
    assert.match(p.entryReason, /40.0%.*25.9¢.*Selected by value/);
  }
});
test('cheap alone is rejected if its lower probability does not cover fees and minimum edge', () => {
  const f = fixture(); f.setModel({ up: .15, down: .85, lowerUp: .08, lowerDown: .78 });
  f.book('UP', .25, .24); f.book('DOWN', .86, .85); f.consider();
  assert.equal(f.r.pending, null); assert.equal(f.a.positions.length, 0);
});
test('both qualifying sides compete on executable edge; price or win chance alone cannot choose', () => {
  const books = { UP: { asks: [{ price: .3, size: 100 }] }, DOWN: { asks: [{ price: .4, size: 100 }] } };
  const model = { status: 'READY', up: .42, down: .58, lowerUp: .35, lowerDown: .51 };
  let choices = rankEntryCandidates(books, model, 30, { rate: .05, exponent: 1 });
  assert.equal(choices.length, 2); assert.equal(choices[0].side, 'DOWN');
  model.up = .58; model.down = .42; model.lowerUp = .51; model.lowerDown = .35;
  choices = rankEntryCandidates(books, model, 30, { rate: .05, exponent: 1 });
  assert.equal(choices.length, 1); assert.equal(choices[0].side, 'UP');
});
test('equal conservative edges prefer the lower all-in cost and unavailable models never rank', () => {
  const books = { UP: { asks: [{ price: .3, size: 100 }] }, DOWN: { asks: [{ price: .2, size: 100 }] } };
  const model = { status: 'READY', up: .55, down: .45, lowerUp: .48, lowerDown: .38 };
  const choices = rankEntryCandidates(books, model, 30, { rate: 0, exponent: 1 });
  assert.equal(choices.length, 2); assert.equal(choices[0].side, 'DOWN');
  assert.deepEqual(rankEntryCandidates(books, { ...model, status: 'WAITING' }, 30, { rate: 0, exponent: 1 }), []);
});
test('there is no forced trade, 94-cent trigger, fixed 90-cent stop or recovery buy', () => {
  const f = fixture(); f.book('UP', .94, .93); f.consider(); assert.equal(f.a.positions.length, 0);
  assert.match(f.r.status, /No executable/);
  assert.throws(() => f.bot.stopPosition(), /not part/);
});
test('unknown fee data, duplicate levels, future, stale and wrong token books cannot enter', () => {
  for (const invalid of [
    q => { q.exchangeAt -= 4000; }, q => { q.exchangeAt += 1; }, q => { q.tokenId = 'wrong'; },
    q => { q.asks.push({ ...q.asks[0] }); },
  ]) {
    const f = fixture(); f.book(); invalid(f.r.quotes.UP); f.consider(); assert.equal(f.r.pending, null);
  }
  const f = fixture(); f.book(); delete f.r.market.feeSchedule; f.consider(); assert.equal(f.r.pending, null);
});
test('no entry in last 20 seconds, including pending requests crossing the cutoff', () => {
  const f = fixture(); f.advance(269500); f.book(); f.consider();
  assert.ok(f.r.pending); f.advance(500); f.book(); f.consider();
  assert.equal(f.a.positions.length, 0); assert.equal(f.r.pending, null);
});
test('held position does not buy more or automatically flip when opposite side looks attractive', () => {
  const f = fixture(), p = f.enter(); f.advance(); f.book(); f.book('DOWN', .1, .09); f.consider();
  assert.equal(f.a.positions.length, 1); assert.equal(f.a.positions[0], p); assert.equal(f.r.pending, null);
});
test('configured entry pause blocks new buys but continues managing held positions', () => {
  const f = fixture();
  const production = new ProbabilityBot({ now: () => f.now, feed: f.feed, marketData: f.data });
  assert.equal(production.snapshot().strategy.entriesPaused, false);
  assert.equal(production.snapshot().validation.entriesPaused, false);
  f.bot.entriesPaused = true;
  f.book('UP'); f.bot.consider('5m', f.now);
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.r.pending, null);
  assert.equal(f.r.decision.action, 'WAIT');
  assert.match(f.r.decision.reason, /entries are paused for validation/);

  const managed = fixture(), p = managed.enter();
  managed.bot.entriesPaused = true;
  managed.setModel({ up: .2, lowerUp: .13 });
  managed.advance(); managed.book('UP', .52, .50); managed.consider();
  assert.equal(p.status, 'OPEN');
  assert.equal(p.exitIntent.reason, 'BID_ABOVE_FAIR_VALUE');
  assert.equal(managed.r.decision.action, 'SELL_PENDING');
});
test('paused validation records one forecast per window and resolves it officially', async () => {
  const f = fixture();
  f.bot.entriesPaused = true;
  f.advance(200000); // 90 seconds remain in the five-minute window.
  f.book('UP', .40, .39); f.book('DOWN', .61, .60);
  f.consider();
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.bot.validationSamples.length, 1);
  assert.equal(f.bot.validationSamples[0].secondsRemaining, 90);
  assert.equal(f.bot.validationSamples[0].quotes.UP.fresh, true);
  f.advance(5000); f.book('UP', .41, .40); f.book('DOWN', .60, .59); f.consider();
  assert.equal(f.bot.validationSamples.length, 1);
  f.advance(85000); await f.bot.settle(f.now);
  assert.equal(f.bot.validationSamples[0].winner, null);
  f.advance(30000); await f.bot.settle(f.now);
  assert.equal(f.bot.validationSamples[0].winner, 'UP');
  assert.equal(f.bot.validationSummary().resolvedSamples, 1);
  near(f.bot.validationSummary().brierScoreUp, .09);
  assert.equal(f.bot.validationSummary().recentSamples[0].winner, 'UP');
});
test('validation outcome needs two matching official checks before scoring', async () => {
  const f = fixture();
  f.bot.validationSamples = [{ marketId: 'm', marketSlug: 'btc-updown-5m-test',
    windowStart: START, windowEnd: START + 300000, observedAt: START + 100000,
    secondsRemaining: 200, probabilityUp: .7, probabilityDown: .3, winner: null }];
  f.advance(300000);
  f.data.resolvedWinner = () => 'UP';
  await f.bot.settle(f.now);
  assert.equal(f.bot.validationSummary().resolvedSamples, 0);
  assert.equal(f.bot.validationSummary().recentSamples[0].candidateWinner, 'UP');
  f.advance(30000);
  f.data.resolvedWinner = () => 'DOWN';
  await f.bot.settle(f.now);
  assert.equal(f.bot.validationSummary().resolvedSamples, 0);
  assert.equal(f.bot.validationSummary().recentSamples[0].candidateWinner, 'DOWN');
  f.advance(30000); await f.bot.settle(f.now);
  assert.equal(f.bot.validationSummary().resolvedSamples, 1);
  assert.equal(f.bot.validationSummary().recentSamples[0].winner, 'DOWN');
});
test('validation audit keeps a forecast pending until the official result is final', async () => {
  const f = fixture();
  f.data.resolvedWinner = () => null;
  f.bot.validationSamples = [{ marketId: 'm', marketSlug: 'btc-updown-5m-test',
    windowStart: START, windowEnd: START + 300000, observedAt: START + 100000,
    secondsRemaining: 200, probabilityUp: .7, probabilityDown: .3, winner: null }];
  f.advance(300000); await f.bot.settle(f.now);
  const summary = f.bot.validationSummary();
  assert.equal(summary.resolvedSamples, 0);
  assert.equal(summary.pendingSamples, 1);
  assert.match(summary.recentSamples[0].resolutionError, /not closed/);
});
test('strategy exits never sell below entry cost after entry and exit fees', () => {
  const f = fixture(), p = f.enter();
  f.setModel({ up: .2, down: .8, lowerUp: .13, lowerDown: .73 });
  f.advance(); f.book('UP', .35, .34); f.consider(); assert.ok(p.exitIntent);
  assert.equal(f.a.history.length, 0);
  f.advance(); f.book('UP', .31, .30); f.consider();
  assert.equal(p.status, 'OPEN'); near(p.shares, 50); assert.equal(f.a.history.length, 0);
  near(f.a.cash, 1500 - p.cost - p.entryFees);
  f.advance(500); f.book('UP', .51, .50); f.consider();
  f.advance(500); f.book('UP', .51, .50); f.consider();
  assert.equal(p.status, 'MODEL_EXIT'); assert.ok(p.pnl > 0);
  near(f.a.cash, 1500 + p.pnl); near(p.pnl, p.proceeds - p.cost - p.entryFees);
});
test('partial exits skip bid levels whose net proceeds do not cover entry cost', () => {
  const f = fixture(), p = f.enter(); f.setModel({ up: .2, lowerUp: .13 });
  const book = () => f.book('UP', .52, .50, 10, {
    bids: [{ price: .50, size: 10 }, { price: .40, size: 50 }],
  });
  f.advance(); book(); f.consider();
  f.advance(); book(); f.consider();
  near(p.shares, 40);
  assert.deepEqual(p.sales.map(sale => sale.price), [.50]);
  assert.ok(p.proceeds > (p.cost + p.entryFees) * 10 / p.initialShares);
});
test('model exits are blocked above 80 cents and cancel any pending exit intent', () => {
  const cases = [
    { entryProbability: .7, model: { up: .2, lowerUp: .13 } },
    { entryProbability: .95, model: { up: .84, lowerUp: .77 } },
  ];
  for (const scenario of cases) {
    const f = fixture(), p = f.enter();
    p.entryProbability = scenario.entryProbability;
    f.setModel(scenario.model);
    f.advance(); f.book('UP', .82, .81);
    p.exitIntent = { reason: 'PROBABILITY_DETERIORATED', at: f.now - 1000,
      bookAt: f.r.quotes.UP.exchangeAt - 1000 };
    f.consider();
    assert.equal(p.status, 'OPEN');
    assert.equal(p.shares, 50);
    assert.equal(p.exitIntent, null);
    assert.equal(f.a.history.length, 0);
    assert.equal(f.r.decision.action, 'HOLD');
    assert.match(f.r.decision.reason, /above \$0\.80; model exits are paused/);
  }
});
test('a profitable exit at exactly 80 cents remains eligible', () => {
  const f = fixture(), p = f.enter(); f.setModel({ up: .6, lowerUp: .53 });
  f.advance(); f.book('UP', .81, .80); f.consider();
  assert.equal(f.r.decision.action, 'SELL_PENDING');
  f.advance(500); f.book('UP', .81, .80); f.consider();
  assert.equal(p.status, 'MODEL_EXIT'); assert.ok(p.pnl > 0); near(p.exitPrice, .80);
});
test('missing model does not invent a stop or zero valuation', () => {
  const f = fixture(); f.enter(); f.advance(); f.setModel({ status: 'WAITING', reason: 'feed stale' });
  f.book('UP', .2, .19); f.consider();
  assert.equal(f.a.positions.length, 1); assert.match(f.r.status, /Model inputs unavailable/);
  f.advance(6000); assert.equal(f.bot.snapshot().accounts['5m'].equity, null);
});
test('partial market exits cannot reuse unchanged visible liquidity and reconcile correctly', () => {
  const f = fixture(), p = f.enter(); f.setModel({ up: .2, lowerUp: .13 });
  f.advance(); f.book('UP', .52, .50, 10); f.consider();
  f.advance(); f.book('UP', .52, .50, 10); f.consider(); near(p.shares, 40);
  f.advance(); f.book('UP', .52, .50, 10); f.consider(); near(p.shares, 40);
  f.advance(); f.book('UP', .52, .50, 50); f.consider();
  assert.equal(p.status, 'MODEL_EXIT'); near(p.sales.reduce((s, x) => s + x.shares, 0), 50);
  near(f.a.cash, 1500 + p.pnl);
});
test('cooldown prevents immediate reverse entries; later opposite purchases require their own edge', () => {
  const f = fixture(); f.enter(); f.setModel({ up: .6, down: .4, lowerUp: .53, lowerDown: .33 });
  f.advance(); f.book('UP', .81, .80); f.consider();
  f.advance(500); f.book('UP', .81, .80); f.consider();
  assert.equal(f.a.history.length, 1); assert.ok(f.a.history[0].pnl > 0);
  f.setModel({ up: .2, down: .8, lowerUp: .13, lowerDown: .73 });
  f.book('DOWN'); f.consider(); assert.equal(f.r.pending, null);
  f.advance(4999); f.book('DOWN'); f.consider(); assert.equal(f.r.pending, null);
  f.advance(1); f.book('DOWN'); f.consider(); assert.equal(f.r.pending.side, 'DOWN');
});
test('global open-cost budget counts unresolved positions and never borrows cash', () => {
  const f = fixture(); const p = f.enter();
  f.a.positions.push({ ...p, id: 'old', windowStart: START - 300000, cost: 50, entryFees: 0 });
  const budget = f.bot.riskBudget(f.a); assert.ok(budget < 6);
  f.a.cash = 0; assert.equal(f.bot.riskBudget(f.a), 0);
});
test('window entry limit allows more than ten entries and blocks entry 21', () => {
  const f = fixture();
  const limit = f.bot.snapshot().strategy.maxEntriesPerWindow;
  assert.equal(limit, 20);
  f.a.history = Array.from({ length: limit - 1 }, (_, i) => ({ id: String(i), windowStart: START, pnl: 0 }));
  const p = f.enter();
  assert.ok(p); assert.equal([...f.a.positions, ...f.a.history].filter(x => x.windowStart === START).length, 20);
  const g = fixture(); g.a.history = Array.from({ length: limit }, (_, i) => ({ id: String(i), windowStart: START, pnl: 0 }));
  g.book(); g.consider(); assert.equal(g.r.pending, null); assert.match(g.r.status, /20-entry/);
});
test('unchanged consumed ask size cannot be reused on another purchase', () => {
  const f = fixture(); f.enter();
  const depth = f.r.entryDepths.UP.levels['0.4']; near(depth.available, 450);
  // Simulate no new liquidity at that price; a new timestamp alone is not replenishment.
  depth.available = 0; f.a.positions = []; f.advance(16000); f.book(); f.consider();
  assert.equal(f.r.pending, null); near(f.r.entryDepths.UP.levels['0.4'].available, 0);
  f.advance(); f.book('UP', .4, .39, 550); f.consider();
  assert.equal(f.r.pending.side, 'UP');
});
test('official settlement pays only remaining shares once and includes prior sale fees', async () => {
  const f = fixture(), p = f.enter(); f.setModel({ up: .2, lowerUp: .13 });
  f.advance(); f.book('UP', .52, .50, 10); f.consider();
  f.advance(); f.book('UP', .52, .50, 10); f.consider(); near(p.shares, 40);
  const netSold = p.proceeds;
  f.advance(300000); await f.bot.settle(f.now);
  assert.equal(p.status, 'RESOLVED'); near(p.payout, 40 + netSold); near(f.a.cash, 1500 + p.pnl);
  const cash = f.a.cash; f.advance(11000); await f.bot.settle(f.now); near(f.a.cash, cash);
});
test('official losing settlement is zero, never a modeled $1 credit at a 99-cent mark', async () => {
  const f = fixture(), p = f.enter(); f.data.resolvedWinner = () => 'DOWN';
  f.advance(300000); await f.bot.settle(f.now);
  near(p.payout, 0); near(p.pnl, -p.cost - p.entryFees);
});
test('restart restores open positions/cash and partial sales without duplicate fills', () => {
  const f = fixture(), p = f.enter(); f.setModel({ up: .2, lowerUp: .13 });
  f.advance(); f.book('UP', .52, .50, 10); f.consider();
  f.advance(); f.book('UP', .52, .50, 10); f.consider();
  f.bot.validationSamples = [{ marketId: 'm', marketSlug: 'btc-updown-5m-test', windowStart: START,
    windowEnd: START + 300000, observedAt: START + 100000, secondsRemaining: 200,
    probabilityUp: .7, probabilityDown: .3, winner: null }];
  const saved = structuredClone({ strategyId: ProbabilityBot.STRATEGY.id, accounts: f.bot.accounts,
    events: [], tradeSequence: 1, validationSamples: f.bot.validationSamples });
  const g = fixture(); g.advance(f.now - g.now); g.bot.restoreLedger(saved);
  assert.deepEqual(g.bot.validationSamples, saved.validationSamples);
  g.setModel({ up: .2, lowerUp: .13 }); g.advance(); g.book('UP', .4, .39, 10); g.consider();
  near(g.a.cash, 1500); // fixture reference is replaced on restore; restored account checked below.
  near(g.bot.accounts['5m'].positions[0].shares, 40);
  near(g.bot.accounts['5m'].cash, f.a.cash);
  const bad = structuredClone(saved); bad.accounts['5m'].cash += 1;
  assert.throws(() => g.bot.restoreLedger(bad), /reconciliation/);
  assert.ok(p.shares < 50);
});
test('strategy replacement archives old ledger and resets once; restart preserves new history', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probability-reset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'ledger.json')), f = fixture(); f.bot.ledgerStore = store;
  const old = { strategyId: 'invented-btc5m-time-aware-twap-value-v1', accounts: {} };
  await store.save(old);
  assert.equal(await restoreOrResetLedger(f.bot, old, ProbabilityBot.STRATEGY.id), 'reset');
  near(store.load().accounts['5m'].cash, 1500); assert.ok(fs.readdirSync(dir).length >= 2);
  f.enter(); await f.bot.flushLedger();
  const g = fixture(); g.bot.ledgerStore = store;
  assert.equal(await restoreOrResetLedger(g.bot, store.load(), ProbabilityBot.STRATEGY.id), 'restored');
  near(g.bot.accounts['5m'].cash, f.a.cash); assert.equal(g.bot.accounts['5m'].positions.length, 1);
});
test('feed accepts only matching BTC Chainlink frames, filters future points and stops cleanly', () => {
  const feed = new Feed({ now: () => START });
  feed.ingest({ topic: 'crypto_prices_chainlink', payload: { symbol: 'eth/usd', timestamp: START, value: 100 } });
  feed.ingest({ topic: 'crypto_prices_chainlink', payload: { symbol: 'btc/usd', timestamp: START + 1, value: 100 } });
  assert.equal(feed.chainlink.length, 0);
  feed.ingest({ topic: 'crypto_prices', type: 'subscribe', payload: { symbol: 'btc/usd',
    data: [{ timestamp: START - 1000, value: 60000 }, { timestamp: START, value: 60001 }] } });
  assert.equal(feed.chainlink.length, 2); feed.stop();
});
test('feed validates official TWAP rules, reference identity and history freshness', async () => {
  const requests = [];
  const feed = new Feed({ now: () => START + 10000, fetchImpl: async url => {
    requests.push(String(url)); return { ok: true, json: async () => ({ openPrice: 60000, timestamp: START + 5000 }) };
  } });
  const m = { start: START, end: START + 300000, raw: { description: 'Chainlink time-weighted average TWAP',
    resolutionSource: 'https://data.chain.link/streams/btc-usd-twap-60s-streams' } };
  await feed.refreshReference(m);
  near(feed.reference.price, 60000); assert.match(requests[0], /eventStartTime=/);
  feed.reference = null; feed.nextReference = 0;
  await feed.refreshReference({ ...m, raw: { description: 'Last Binance spot price' } });
  assert.equal(feed.reference, null); assert.match(feed.referenceError, /Unsupported settlement/);
});
test('history refresh merges small incremental requests without losing its ten-minute context', async () => {
  let now = START, limit;
  const feed = new Feed({ now: () => now, fetchImpl: async url => {
    limit = new URL(url).searchParams.get('limit');
    const count = Number(limit);
    return { ok: true, json: async () => Array.from({ length: count }, (_, i) =>
      [0, 0, 0, 0, '60000', 0, now - (count - i) * 1000]) };
  } });
  await feed.refreshHistory(); assert.equal(limit, '650'); assert.equal(feed.binance.length, 650);
  now += 5000; await feed.refreshHistory();
  assert.equal(limit, '15'); assert.ok(feed.binance.length >= 645);
});
test('production refresh runs the model path, not the removed 94-cent logic', async () => {
  const f = fixture();
  const market = f.r.market;
  f.data.getBtcMarket = async () => market;
  f.data.getBook = async token => ({ asset_id: token, timestamp: f.now,
    bids: [{ price: '.39', size: '500' }], asks: [{ price: '.40', size: '500' }] });
  await f.bot.refresh('5m', f.now); assert.equal(f.r.pending.side, 'UP');
  f.advance(); await f.bot.refresh('5m', f.now);
  assert.equal(f.a.positions.length, 1); near(f.a.positions[0].shares, 50);
});
