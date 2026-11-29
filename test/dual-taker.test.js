'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {DualTakerBot,STRATEGY,takerPlan}=require('../dual-taker-bot');
const {quote}=require('../calibrated-bot');
const {restoreOrResetLedger}=require('../index');
const START=1800000000000;
function fixture(){
 let now=START;
 const m={id:'m',slug:'test',title:'BTC',start:START,end:START+300000,tokens:{UP:'up',DOWN:'down'},
   raw:{},feesEnabled:true,feeSchedule:{rate:.05,exponent:1}};
 const b=new DualTakerBot({now:()=>now,feed:{snapshot:()=>({}),stop(){}},marketData:{
   getMarket:async()=>m,resolvedWinner:x=>x.winner||null}});
 const r=b.records['5m'];r.market=m;
 const books=(up=.6,down=.4,size=1000)=>{for(const [side,ask]of [['UP',up],['DOWN',down]])r.quotes[side]=quote({
   asset_id:m.tokens[side],timestamp:now,bids:[{price:ask-.01,size}],asks:[{price:ask,size}]},m,side,now);};
 const at=ms=>{now=START+ms;};
 const buy=()=>{books();b.consider('5m',now);at(500);books();b.activateWindowOrders(START);};
 return{b,r,m,at,books,buy,a:b.accounts['5m']};
}
test('both boxes buy asks, not .45 limits, after 500ms and debit entry fees',()=>{
 const f=fixture();f.books();f.b.consider('5m',START);
 f.at(499);f.b.activateWindowOrders(START);assert.equal(f.a.positions.length,0);
 f.at(500);f.books();f.b.activateWindowOrders(START);
 assert.equal(f.a.positions.length,2);
 const up=f.a.positions.find(p=>p.side==='UP'),down=f.a.positions.find(p=>p.side==='DOWN');
 assert.equal(up.shares,100);assert.equal(up.entryPrice,.6);assert.equal(down.entryPrice,.4);
 assert.equal(up.entryFees,1.2);assert.equal(down.entryFees,1.2);
 assert.equal(f.a.cash,1397.6);assert.equal(f.b.snapshot().execution.makerRebates,0);
 f.b.activateWindowOrders(START);assert.equal(f.a.positions.length,2);
});
test('IOC uses multiple ask levels with partial depth and no retries or maker fills',()=>{
 const f=fixture();f.books(.4,.6,30);f.b.consider('5m',START);
 f.at(500);f.books(.4,.6,30);f.b.activateWindowOrders(START);
 assert.equal(f.a.positions[0].shares,30);
 assert.equal(f.b.boxWindows[START].orders.UP.status,'IOC_PARTIAL');
 f.at(600);f.b.handleMakerTrade({asset_id:'up',side:'SELL',price:.2,size:10000,timestamp:START+600});
 f.books();f.b.consider('5m',START+600);f.b.activateWindowOrders(START);
 assert.equal(f.a.positions.length,2);assert.equal(f.a.positions[0].shares,30);
 const p=takerPlan({asks:[{price:.4,size:50},{price:.6,size:100}]},1000,{rate:.05,exponent:1});
 assert.equal(p.shares,100);assert.equal(p.cost,50);assert.equal(p.fees,1.2);
});
test('extra order value adds dollars to base shares and fees are additional',()=>{
 const p=takerPlan({asks:[{price:.6,size:1000}]},1000,{rate:.05,exponent:1},30);
 assert.equal(p.shares,150);assert.equal(p.cost,90);assert.equal(p.fees,1.8);
});
test('cash limits include fees and never borrow',()=>{
 const p=takerPlan({asks:[{price:.5,size:1000}]},10,{rate:.05,exponent:1});
 assert.ok(p.cost+p.fees<=10);assert.ok(p.shares<20);assert.equal(p.complete,false);
});
test('missing fee schedule or stale book skips the entry, never assumes zero fee',()=>{
 const f=fixture();f.books();f.b.consider('5m',START);delete f.m.feeSchedule;
 f.at(500);f.books();f.b.activateWindowOrders(START);
 assert.equal(f.a.positions.length,0);assert.match(f.b.boxWindows[START].orders.UP.reason,/schedule/);
 const g=fixture();g.books();g.b.consider('5m',START);g.at(4000);g.b.activateWindowOrders(START);
 assert.equal(g.a.positions.length,0);
});
test('TP/SL unchanged with zero exit fees and P&L net of entry fee',()=>{
 const f=fixture();f.buy();f.at(600);f.books(.995,.02);f.r.quotes.UP.bestBid=.99;f.r.quotes.DOWN.bestBid=.01;
 f.b.consider('5m',START+600);
 const up=f.a.history.find(p=>p.side==='UP'),down=f.a.history.find(p=>p.side==='DOWN');
 assert.equal(up.status,'TAKE_PROFIT');assert.equal(up.pnl,38.8);assert.equal(up.exitFees,0);
 assert.ok(Math.abs(down.pnl-(-40.2))<1e-8);assert.equal(down.exitFees,0);
});
test('official settlement and restart reconcile fee-bearing ledger without a second reset',async()=>{
 const f=fixture();f.buy();f.at(300001);f.m.winner='UP';await f.b.settle(START+300001);
 assert.equal(f.a.positions.length,0);assert.ok(Math.abs(f.a.history.reduce((s,p)=>s+p.pnl,0)+2.4)<1e-8);
 let saved;f.b.ledgerStore={save:async s=>saved=s};await f.b.flushLedger();
 assert.equal(saved.strategyId,STRATEGY.id);
 const g=fixture();g.b.restoreLedger(saved);assert.equal(g.b.accounts['5m'].cash,1497.6);
 let archives=0;g.b.ledgerStore={save:async()=>{},archive:async()=>{archives++;}};
 assert.equal(await restoreOrResetLedger(g.b,saved,STRATEGY.id),'restored');assert.equal(archives,0);
});
test('each box independently latches paused once cumulative realized P&L reaches $300',()=>{
 const f=fixture();
 f.b.boxState.UP.cumulativePnl=299.99;
 assert.equal(f.b.updateProfitTargetPauses(),false);
 assert.equal(f.b.boxState.UP.paused,false);
 f.b.boxState.UP.cumulativePnl=300;
 assert.equal(f.b.updateProfitTargetPauses(),true);
 assert.equal(f.b.boxState.UP.paused,true);
 assert.equal(f.b.boxState.UP.profitTargetReached,true);
 assert.equal(f.b.boxState.DOWN.paused,false);
 f.b.boxState.UP.cumulativePnl=250;
 f.b.updateProfitTargetPauses();
 assert.equal(f.b.boxState.UP.paused,true);
  assert.equal(f.b.snapshot().boxes.UP.profitTargetReached,true);
 assert.equal(STRATEGY.profitTarget,300);
});
test('completed window P&L applies the profit target before the next window',()=>{
 const f=fixture(),start=START-300000;
 f.b.boxState.UP.cumulativePnl=299;
 f.b.boxWindows[String(start)]={windowStart:start,windowEnd:START-100,completed:false,
   skippedLate:false,orders:{UP:{status:'FILLED'},DOWN:{status:'FILLED'}}};
 f.a.history.push({strategyId:STRATEGY.id,boxSide:'UP',side:'UP',windowStart:start,pnl:1});
 f.b.finalizeWindows(START);
 assert.equal(f.b.boxState.UP.cumulativePnl,300);
 assert.equal(f.b.boxState.UP.paused,true);
 assert.equal(f.b.boxState.DOWN.paused,false);
});
test('10-window size review retains winner profit divided by 10 without pausing below target',()=>{
 const f=fixture();for(let i=0;i<10;i++)f.b.boxWindows[START+i*300000]={
   windowStart:START+i*300000,completed:true,pnl:{UP:30,DOWN:-20},orders:{}};
 f.b.reviewCompletedWindows();assert.equal(f.b.boxState.UP.paused,false);
 assert.equal(f.b.boxState.DOWN.paused,false);
 assert.equal(f.b.boxState.DOWN.extraOrderValue,30);
 assert.equal(f.b.lastReview.upPnl,300);
 assert.equal(f.b.lastReview.action.includes('No box has reached the $300 target'),true);
});
test('10-window size review cannot resume a box that reached its profit target',()=>{
 const f=fixture();f.b.boxState.UP.cumulativePnl=300;f.b.updateProfitTargetPauses();
 for(let i=0;i<10;i++)f.b.boxWindows[START+i*300000]={
   windowStart:START+i*300000,completed:true,pnl:{UP:0,DOWN:-20},orders:{}};
 f.b.reviewCompletedWindows();
 assert.equal(f.b.boxState.UP.paused,true);
 assert.equal(f.b.boxState.UP.profitTargetReached,true);
 assert.equal(f.b.boxState.DOWN.paused,false);
 assert.equal(f.b.lastReview.action.includes('Keep UP paused at the $300 target'),true);
});
test('late startup skips current window and reset archives maker history once',async()=>{
 const f=fixture();f.at(11000);f.books();f.b.consider('5m',START+11000);
 assert.equal(f.b.boxWindows[START].orders.UP.status,'SKIPPED_LATE_START');
 const g=fixture();let archived=0,saved;g.b.ledgerStore={archive:async()=>archived++,save:async s=>saved=s};
 assert.equal(await restoreOrResetLedger(g.b,{strategyId:'invented-btc5m-dual-box-maker-adaptive-v8'},
   STRATEGY.id),'reset');
 assert.equal(archived,1);assert.equal(saved.accounts['5m'].cash,1500);
 assert.equal(saved.accounts['5m'].positions.length,0);assert.equal(saved.accounts['5m'].history.length,0);
});
