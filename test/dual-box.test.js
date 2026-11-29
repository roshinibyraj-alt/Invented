'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { DualBoxBot, STRATEGY, standardRebateRate } = require('../dual-box-bot');
const { quote } = require('../calibrated-bot');
const { restoreOrResetLedger } = require('../index');
const START = 1800000000000;
function fixture() {
  let now = START;
  const market = { id: 'm', slug: 'btc-test', start: START, end: START + 300000,
    tokens: { UP: 'up', DOWN: 'down' }, raw: {} };
  const feed = { snapshot: () => ({}), stop() {} };
  const data = { getMarket: async () => ({ ...market, winner: 'UP' }), resolvedWinner: m => m.winner };
  const bot = new DualBoxBot({ now: () => now, feed, marketData: data });
  const r = bot.records['5m']; r.market = market;
  const books = (bid = .44, ask = .46, size = 20) => {
    for (const side of ['UP', 'DOWN']) r.quotes[side] = quote({ asset_id: market.tokens[side],
      timestamp: now, bids: [{ price: bid, size }], asks: [{ price: ask, size: 1000 }] }, market, side, now);
  };
  const at = ms => { now = START + ms; };
  const post = () => {
    books(.45, .46);
    bot.consider('5m', now); at(500); books(.45, .46); bot.activateWindowOrders(START);
    return bot.boxWindows[String(START)];
  };
  const trade = (side, price, size) => bot.handleMakerTrade({ asset_id: market.tokens[side],
    side: 'SELL', price, size, timestamp: now });
  return { bot, r, a: bot.accounts['5m'], market, at, books, post, trade };
}
test('orders wait 500ms and are independent, post-only and cash-reserved', () => {
  const f = fixture(); f.books(); f.bot.consider('5m', START);
  const w = f.bot.boxWindows[START];
  f.at(499); f.bot.activateWindowOrders(START);
  assert.equal(w.orders.UP.status, 'SCHEDULED');
  f.at(500); f.books(); f.bot.activateWindowOrders(START);
  assert.equal(w.orders.UP.status, 'RESTING'); assert.equal(w.orders.DOWN.status, 'RESTING');
  assert.equal(w.orders.UP.requestedShares, 100); assert.equal(f.bot.reservedOrderCash(), 90);
  assert.equal(f.a.positions.length, 0);
});
test('quote touches cannot fill; seller volume clears queue; fills stay 0.45 on trade-through', () => {
  const f = fixture(), w = f.post();
  f.at(600);
  f.bot.applyBookMessage({ asset_id: 'up', timestamp: START+600,
    bids: [{ price: '.39', size: '100' }], asks: [{ price: '.40', size: '100' }] });
  assert.equal(f.a.positions.length, 0);
  f.at(700); f.trade('UP', .45, 10); assert.equal(f.a.positions.length, 0);
  f.at(800); f.trade('UP', .45, 30);
  assert.equal(f.a.positions[0].shares, 20);
  f.at(900); f.trade('UP', .39, 200);
  assert.equal(f.a.positions[0].shares, 100); assert.equal(f.a.positions[0].entryPrice, .45);
  assert.equal(f.a.positions[0].cost, 45); assert.equal(f.a.cash, 1455);
  assert.equal(w.orders.UP.status, 'FILLED'); assert.equal(w.orders.DOWN.filledShares, 0);
  f.trade('UP', .39, 200); assert.equal(f.a.cash, 1455);
});
test('crossing limit is rejected instead of invented maker fill', () => {
  const f = fixture(); f.books(.39,.40); f.bot.consider('5m', START);
  f.at(500); f.books(.39,.40); f.bot.activateWindowOrders(START);
  assert.equal(f.bot.boxWindows[START].orders.UP.status, 'POST_ONLY_REJECTED');
  assert.equal(f.a.positions.length, 0);
});
test('no fills before placement, from buyer prints or after window close', () => {
  const f = fixture(); const w = f.post();
  f.at(500); f.trade('UP', .40, 1000); assert.equal(f.a.positions.length, 0);
  f.at(600); f.bot.handleMakerTrade({asset_id:'up',side:'BUY',price:.4,size:1000,timestamp:START+600});
  assert.equal(f.a.positions.length, 0);
  f.at(300000); f.trade('UP', .40, 1000); assert.equal(f.a.positions.length, 0);
  f.bot.expireWindowOrders(START+300000); assert.equal(w.orders.UP.status, 'EXPIRED');
  assert.equal(f.bot.reservedOrderCash(), 0);
});
test('TP credits synthetic one dollar; zero fees, correct realized P&L', () => {
  const f = fixture(); f.post(); f.at(600); f.trade('UP',.4,100);
  f.at(700); f.books(.99,.995); f.bot.consider('5m',START+700);
  assert.equal(f.a.positions.length,0); assert.equal(f.a.history[0].pnl,55);
  assert.equal(f.a.cash,1555); assert.equal(f.a.history[0].exitFees,0);
});
test('SL uses finite visible depth without fee debits', () => {
  const f = fixture(); f.post(); f.at(600); f.trade('UP',.4,100);
  f.at(700); f.books(.01,.02,20); f.bot.consider('5m',START+700);
  assert.equal(f.a.positions[0].shares,80); assert.equal(f.a.positions[0].exitFees,0);
  assert.ok(Math.abs(f.a.cash-1455.2)<1e-8);
  f.bot.consider('5m',START+700); assert.equal(f.a.positions[0].shares,80);
});
test('unclosed positions await official resolution and settle only from the official result', async () => {
  const f = fixture(); f.post(); f.at(600); f.trade('UP',.4,100);
  f.at(300001); f.bot.data.resolvedWinner=()=>null;
  await f.bot.settle(START+300001); assert.equal(f.a.positions.length,1);
  f.at(311000); f.bot.data.resolvedWinner=()=> 'UP';
  await f.bot.settle(START+311000); assert.equal(f.a.positions.length,0);
  assert.equal(f.a.history[0].pnl,55); assert.equal(f.a.cash,1555);
});
test('10 completed windows allocate winner profit divided by 10 in order dollars', () => {
  const f = fixture();
  for(let i=0;i<10;i++) f.bot.boxWindows[START+i*300000]={windowStart:START+i*300000,
    completed:i<9,pnl:{UP:30,DOWN:-20},orders:{}};
  f.bot.reviewCompletedWindows(); assert.equal(f.bot.lastReview,null);
  f.bot.boxWindows[START+9*300000].completed=true; f.bot.reviewCompletedWindows();
  assert.equal(f.bot.boxState.UP.paused,true); assert.equal(f.bot.boxState.DOWN.paused,false);
  assert.equal(f.bot.boxState.DOWN.orderValue,75); assert.equal(f.bot.lastReview.upPnl,300);
  f.bot.reviewCompletedWindows(); assert.equal(f.bot.reviewHistory.length,1);
});
test('maker rebates are tiered estimates, not a guaranteed flat payment', () => {
  assert.equal(standardRebateRate(199999),0); assert.equal(standardRebateRate(200000),.03);
  assert.equal(standardRebateRate(1000000),.07); assert.equal(standardRebateRate(4000000),.1);
  assert.equal(standardRebateRate(10000000),.15);
});
test('new ledger restores partials above 50 shares and reconciles cash across restart', async () => {
  const f = fixture(); f.post(); f.at(600); f.trade('UP',.40,80);
  let saved; f.bot.ledgerStore={save:async s=>{saved=s;}};
  await f.bot.flushLedger();
  const other=fixture(); other.bot.restoreLedger(saved);
  assert.equal(other.a.cash,1500); // reference belongs to constructor's former account
  assert.equal(other.bot.accounts['5m'].cash,1464);
  assert.equal(other.bot.accounts['5m'].positions[0].shares,80);
  assert.equal(other.bot.snapshot().strategy.id,STRATEGY.id);
});
test('strategy upgrade resets once and archives; restart restores, not resets', async () => {
  let archived=0,saved; const f=fixture();
  f.bot.ledgerStore={archive:async()=>{archived++;},save:async s=>{saved=s;}};
  const old={strategyId:'invented-btc5m-cheap-only-tpsl-v7',accounts:{old:true}};
  assert.equal(await restoreOrResetLedger(f.bot,old,STRATEGY.id),'reset');
  assert.equal(archived,1); assert.equal(saved.accounts['5m'].cash,1500);
  assert.equal(saved.accounts['5m'].history.length,0); assert.equal(saved.accounts['5m'].positions.length,0);
  const fresh=fixture(); fresh.bot.ledgerStore=f.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(fresh.bot,saved,STRATEGY.id),'restored');
  assert.equal(archived,1); assert.ok(fresh.bot.ledgerReset.at);
});
test('WebSocket batch book changes preserve every changed level', () => {
  const f=fixture();f.books();
  f.bot.applyPriceChangeMessage({timestamp:START,price_changes:[
    {asset_id:'up',side:'BUY',price:'.43',size:'10'},
    {asset_id:'up',side:'BUY',price:'.42',size:'15'}]});
  assert.ok(f.r.quotes.UP.bids.some(l=>l.price===.43));
  assert.ok(f.r.quotes.UP.bids.some(l=>l.price===.42));
});
