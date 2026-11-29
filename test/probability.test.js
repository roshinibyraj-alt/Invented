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
  assert.equal(STRATEGY.id, 'invented-btc5m-cheap-only-tpsl-v7');
  assert.equal(STRATEGY.takeProfitBid, .99);
  assert.equal(STRATEGY.takeProfitAccountingPrice, 1);
  assert.equal(STRATEGY.stopLossBid, .01);
  assert.equal(STRATEGY.targetShares, 50);
  assert.equal(STRATEGY.cheapThreshold, .50);
  assert.equal(STRATEGY.entryMode, 'cheap-only');
  assert.equal(STRATEGY.maxEntriesPerWindow, 14);
  assert.equal(STRATEGY.entriesPaused, false);
});

test('cheap phase buys exactly 50 below 50 cents even while the research model is unavailable', () => {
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
  exact.at(0, { upAsk: .50, downAsk: .61 });
  assert.equal(exact.a.positions.length, 0);
  assert.equal(exact.bot.windowSchedules[String(START)].attempts['cheap-0'].status, 'SKIPPED');
  exact.at(5, { upAsk: .39, downAsk: .61 });
  assert.equal(exact.a.positions.length, 0);

  const levels = fixture();
  levels.at(0, { upAsk: .39, downAsk: .61,
    upAsks: [{ price: '.39', size: '49' }, { price: '.50', size: '1000' }] });
  assert.equal(levels.a.positions.length, 0, 'the .50 level cannot complete a cheap-side order');
});

test('later slots also buy the currently cheaper side strictly below 50 cents', () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  f.at(105, { upAsk: .51, downAsk: .49 });
  assert.equal(f.a.positions.length, 2);
  assert.equal(f.a.positions[0].side, 'DOWN');
  assert.equal(f.a.positions[1].side, 'UP');
  assert.equal(f.a.positions[0].scheduledPhase, 'lateCheap');
  assert.equal(f.a.positions[0].scheduledSecond, 105);

  const equality = fixture();
  equality.at(0, { upAsk: .39, downAsk: .61 });
  equality.at(105, { upAsk: .50, downAsk: .51 });
  assert.equal(equality.a.positions.length, 1);
  assert.equal(equality.bot.windowSchedules[String(START)].attempts['lateCheap-0'].status, 'SKIPPED');
});

test('each cheap slot chooses independently, accepts 49c, and can switch UP to DOWN', () => {
  const f = fixture();
  f.at(0, { upAsk: .49, downAsk: .51 });
  f.at(15, { upAsk: .53, downAsk: .47 });
  assert.equal(f.a.positions.length, 2);
  assert.equal(f.a.positions[0].side, 'DOWN');
  assert.equal(f.a.positions[1].side, 'UP');
  assert.equal(f.a.positions[1].entryPrice, .49);
  assert.equal(f.bot.snapshot().sideHoldings.UP.shares, 50);
  assert.equal(f.bot.snapshot().sideHoldings.DOWN.shares, 50);
});

test('late cheap entries select the cheaper side each time, never the expensive side', () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  f.at(105, { upAsk: .39, downAsk: .61 });
  assert.equal(f.a.positions[0].side, 'UP', 'still buys UP while it remains cheaper');
  f.at(120, { upAsk: .65, downAsk: .35 });
  assert.equal(f.a.positions[0].side, 'DOWN', 'next late slot reselects the newly cheaper side');
  assert.ok(f.a.positions.every(p => p.entryPrice < .5));
  assert.equal(f.a.positions.length, 3);
});

test('late cheap slots work without an earlier entry', () => {
  const f = fixture();
  f.at(105, { upAsk: .39, downAsk: .61 });
  assert.equal(f.a.positions.length, 1);
  assert.equal(f.a.positions[0].side, 'UP');
  assert.equal(f.a.positions[0].scheduledPhase, 'lateCheap');
  assert.equal(Object.keys(f.bot.windowSchedules[String(START)].attempts).length, 1);
});

test('equal asks never pick an arbitrary side in either phase', () => {
  const f = fixture();
  f.at(0, { upAsk: .49, downAsk: .49 });
  f.at(105, { upAsk: .51, downAsk: .51 });
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts['cheap-0'].status, 'SKIPPED');
  assert.equal(f.bot.windowSchedules[String(START)].attempts['lateCheap-0'].status, 'SKIPPED');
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

test('between TP/SL boundaries positions ignore model signals and settle on official result', async () => {
  const f = fixture();
  f.at(0, { upAsk: .39, downAsk: .61 });
  const p = f.a.positions[0];
  f.bot.managePosition(p, f.r, f.a, f.now(), {
    status: 'READY', up: .1, down: .9, uncertaintyMargin: .01,
  });
  assert.equal(p.shares, 50);
  assert.equal(p.status, 'OPEN');
  assert.equal(p.exitIntent, undefined);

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

test('independent-phase upgrade resets v5 history once, archives it, then restores without resetting', async () => {
  const f = fixture();
  const prior = {
    id: 'prior-close', side: 'UP', initialShares: 50, shares: 50,
    cost: 10, entryFees: 0, proceeds: 0, exitFees: 0, payout: 11,
    pnl: 1, feeRate: 0, feeExponent: 1, windowStart: START - 300_000,
    status: 'RESOLVED', winner: 'UP',
  };
  const oldLedger = { strategyId: 'invented-btc5m-timed-threshold-tpsl-v5',
    accounts: { '5m': { ...f.a, cash: 1501, history: [prior] } }, events: [], tradeSequence: 7 };
  let saved, archived = 0;
  f.bot.ledgerStore = { save: async value => { saved = value; }, archive: async () => { archived++; } };
  assert.equal(await restoreOrResetLedger(f.bot, oldLedger, STRATEGY.id), 'reset');
  assert.equal(f.a.cash, 1500);
  assert.equal(f.a.history.length, 0);
  assert.equal(f.a.positions.length, 0);
  assert.equal(archived, 1);
  assert.equal(saved.strategyId, STRATEGY.id);
  assert.equal(saved.ledgerReset.fromStrategyId, oldLedger.strategyId);
  f.at(0);
  await f.bot.flushLedger();
  const g = fixture();
  g.bot.ledgerStore = { save: async () => {}, archive: async () => { throw Error('must not reset twice'); } };
  assert.equal(await restoreOrResetLedger(g.bot, saved, STRATEGY.id), 'restored');
  assert.equal(g.bot.accounts['5m'].positions.length, 1);
  assert.equal(g.bot.ledgerReset.at, START);
});

test('cheap-only upgrade preserves v6 cash, history, open positions, reset date, and processed late slots', async () => {
  const f = fixture(); f.at(0); f.at(105);
  f.at(110, { upAsk: .999, upBid: .99 });
  f.at(120, { upAsk: .35, downAsk: .65 });
  f.bot.ledgerReset = { at: START - 12345, fromStrategyId: 'previous' };
  let saved;
  f.bot.ledgerStore = { save: async x => { saved = x; } };
  await f.bot.flushLedger();
  saved.strategyId = 'invented-btc5m-independent-phases-tpsl-v6';
  const sc = saved.windowSchedules[String(START)];
  sc.attempts = Object.fromEntries(Object.entries(sc.attempts).map(([key, x]) =>
    [key.replace(/^lateCheap-/, 'expensive-'), x]));
  const before = JSON.parse(JSON.stringify(saved.accounts));
  const g = fixture();
  let migrated;
  g.bot.ledgerStore = { save: async x => { migrated = x; }, archive: async () => { throw Error('must not reset'); } };
  assert.equal(await restoreOrResetLedger(g.bot, saved, STRATEGY.id), 'migrated');
  assert.deepEqual(g.bot.accounts, before);
  assert.equal(g.bot.ledgerReset.at, START - 12345);
  assert.equal(migrated.strategyId, STRATEGY.id);
  assert.equal(migrated.windowSchedules[String(START)].attempts['lateCheap-0'].status, 'FILLED');
  assert.equal(migrated.windowSchedules[String(START)].attempts['lateCheap-1'].status, 'FILLED');
  g.at(120, { upAsk: .35, downAsk: .65 });
  assert.equal(g.bot.accounts['5m'].positions.length, before['5m'].positions.length, 'does not rebuy a migrated late slot');
  assert.equal(g.bot.accounts['5m'].cash, before['5m'].cash);
  assert.equal(await restoreOrResetLedger(g.bot, migrated, STRATEGY.id), 'restored');
});

test('late cheap fills enforce the below-50c gate at every level, not just best ask', () => {
  const f = fixture();
  f.at(105, { upAsk: .49, downAsk: .51,
    upAsks: [{ price: '.49', size: '49' }, { price: '.50', size: '100' }] });
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(START)].attempts['lateCheap-0'].status, 'SKIPPED');
});

test('TP triggers at 99c bid after buy cutoff, even when paused, and credits synthetic $1', async () => {
  const f = fixture();
  f.at(0);
  f.bot.entriesPaused = true;
  f.at(220, { upAsk: .999, upBid: .989, downAsk: .02, downBid: .01 });
  assert.equal(f.a.history.length, 0, 'bid below threshold does not TP even with a high ask');
  f.at(221, { upAsk: .999, upBid: .99, downAsk: .02, downBid: .01 });
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.a.history[0].status, 'TAKE_PROFIT');
  assert.equal(f.a.history[0].payout, 50);
  assert.equal(f.a.history[0].exitPrice, 1);
  assert.equal(f.a.history[0].takeProfitSynthetic, true);
  assert.equal(f.a.history[0].sales[0].triggerBid, .99);
  assert.equal(f.a.history[0].sales[0].fee, 0);
  assert.ok(Math.abs(f.a.cash - 1530.5) < 1e-6);
  let saved;
  f.bot.ledgerStore = { save: async x => { saved = x; } };
  await f.bot.flushLedger();
  const g = fixture(); g.bot.restoreLedger(saved);
  assert.equal(g.bot.accounts['5m'].history[0].payout, 50);
});

test('SL threshold is inclusive, executes visible bids net of fees, and does not sell stale books', () => {
  const f = fixture();
  f.market.feesEnabled = true; f.market.feeSchedule = { rate: .02, exponent: 1 };
  f.at(0);
  f.at(220, { upAsk: .03, upBid: .011 });
  assert.equal(f.a.history.length, 0);
  f.at(221, { upAsk: .02, upBid: .01, exchangeAgeMs: 4000 });
  assert.equal(f.a.history.length, 0);
  f.at(222, { upAsk: .02, upBid: .01 });
  const p = f.a.history[0];
  assert.equal(p.status, 'STOPPED');
  assert.ok(p.payout < .5 && p.payout > 0);
  assert.ok(p.exitFees > 0);
  assert.ok(Math.abs(p.pnl - (p.payout - p.cost - p.entryFees)) < 1e-8);
  assert.ok(Math.abs(f.a.cash - (1500 + p.pnl)) < 1e-8);
});

test('SL bid depth is shared across positions and survives restart without double-filling', async () => {
  const f = fixture(); f.at(0); f.at(15);
  f.at(220, { upAsk: .02, upBid: .011 });
  f.r.quotes.UP.bestBid = .01;
  f.r.quotes.UP.bids = [{ price: .01, size: 60 }];
  f.bot.consider('5m', f.now());
  assert.equal(f.a.history.length, 1);
  assert.equal(f.a.positions.length, 1);
  assert.equal(f.a.positions[0].shares, 40);
  assert.equal(f.a.positions[0].status, 'STOP_PENDING');
  const cash = f.a.cash;
  f.bot.consider('5m', f.now());
  assert.equal(f.a.cash, cash, 'same book cannot fill twice');
  let saved;
  f.bot.ledgerStore = { save: async x => { saved = x; } };
  await f.bot.flushLedger();
  const g = fixture(); g.bot.restoreLedger(saved);
  g.at(220, { upAsk: .02, upBid: .011 });
  g.r.quotes.UP.bestBid = .01; g.r.quotes.UP.bids = [{ price: .01, size: 60 }];
  g.bot.consider('5m', g.now());
  assert.equal(g.bot.accounts['5m'].cash, cash);
  g.at(221, { upAsk: .1, upBid: .09 });
  assert.equal(g.bot.accounts['5m'].positions.length, 0, 'latched stop finishes even after rebound');
  assert.equal(g.bot.accounts['5m'].history.length, 2);
});

test('SL partial remainder is resolved officially, without new TP/SL fills at window end', async () => {
  const f = fixture(); f.at(0);
  f.at(220, { upAsk: .02, upBid: .011 });
  f.r.quotes.UP.bestBid = .01; f.r.quotes.UP.bids = [{ price: .01, size: 20 }];
  f.bot.consider('5m', f.now());
  assert.equal(f.a.positions[0].shares, 30);
  f.at(300, { upAsk: .999, upBid: .99 });
  assert.equal(f.a.history.length, 0);
  await f.bot.settle(f.now());
  assert.equal(f.a.positions[0].status, 'AWAITING_RESOLUTION');
  f.market.resolvedWinner = 'UP';
  await f.bot.settle(START + 311000);
  assert.equal(f.a.positions.length, 0);
  assert.equal(f.a.history[0].status, 'RESOLVED');
  assert.equal(f.a.history[0].payout, 30.2);
});

test('UP/DOWN holdings summarize remaining shares and share-weighted entries, not a simple mean', () => {
  const f = fixture(); f.at(0); f.at(15, { upAsk: .2, downAsk: .8 });
  f.a.positions[0].shares = 25;
  const h = f.bot.snapshot().sideHoldings;
  assert.equal(h.UP.shares, 75);
  assert.ok(Math.abs(h.UP.averageEntryPrice - (25 * .2 + 50 * .39) / 75) < 1e-8);
  assert.equal(h.UP.liveAsk, .2);
  assert.equal(h.UP.liveBid, .19);
  assert.equal(h.DOWN.shares, 0);
  assert.equal(h.DOWN.averageEntryPrice, null);
});

test('DOWN holdings use their own matching bid for TP; stale or wrong-token prices cannot close them', () => {
  const f = fixture();
  f.at(0, { upAsk: .7, downAsk: .3 });
  assert.equal(f.a.positions[0].side, 'DOWN');
  f.at(220, { upAsk: .02, upBid: .01, downAsk: .999, downBid: .99, exchangeAgeMs: 4000 });
  assert.equal(f.a.history.length, 0);
  f.r.quotes.DOWN.exchangeAt = f.now();
  f.r.quotes.DOWN.tokenId = 'wrong-token';
  f.bot.consider('5m', f.now());
  assert.equal(f.a.history.length, 0);
  f.at(221, { upAsk: .02, upBid: .01, downAsk: .999, downBid: .99 });
  assert.equal(f.a.history[0].side, 'DOWN');
  assert.equal(f.a.history[0].payout, 50);
});

test('holdings distinguish previous-window shares and never display stale live prices', () => {
  const f = fixture(); f.at(0);
  f.a.positions[0].windowStart -= 300000;
  f.a.positions[0].windowEnd -= 300000;
  f.at(220, { upAsk: .999, upBid: .99, exchangeAgeMs: 4000 });
  assert.equal(f.a.history.length, 0, 'current market prices cannot TP a previous-window holding');
  const h = f.bot.snapshot().sideHoldings.UP;
  assert.equal(h.shares, 50);
  assert.equal(h.currentWindowShares, 0);
  assert.equal(h.priorWindowShares, 50);
  assert.equal(h.liveBid, null);
  assert.equal(h.liveAsk, null);
});
