'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {FractalBot,STRATEGY,LEGACY_ID}=require('../fractal-bot');
const {START,fixture}=require('./helpers/fractal-fixtures.cjs');
for(const side of ['UP','DOWN'])test(`${side} uses 50 shares, actual post-500ms prices and entry fees`,()=>{
  const f=fixture(side);f.b.consider('5m',f.now());
  assert.equal(f.r.decision.action,'PENDING');assert.equal(f.a.positions.length,0);
  f.advance(499);f.books(.6);f.b.consider('5m',f.now());assert.equal(f.a.positions.length,0);
  f.advance(1);f.books(.6);f.b.consider('5m',f.now());
  assert.equal(f.a.positions.length,1);const p=f.a.positions[0];
  assert.equal(p.side,side);assert.equal(p.shares,50);assert.equal(p.entryPrice,.6);
  assert.equal(p.entryFees,.6);assert.equal(f.a.cash,1469.4);
  assert.equal(f.b.entryOrders[0].actualLatencyMs,500);
});
test('an old exchange book cannot fill just because local time passed 500ms',()=>{
  const f=fixture();f.b.consider('5m',f.now());const old=f.now();
  f.advance(500);f.books(.5,100,old);f.b.consider('5m',f.now());assert.equal(f.a.positions.length,0);
  f.advance(4501);f.books(.5,100,old);f.b.consider('5m',f.now());assert.equal(f.r.pending,null);
  assert.equal(f.b.entryLocks[String(START)].status,'CANCELLED');
});
test('partial IOC fills cancel the remainder and cannot add another fill this window',()=>{
  const f=fixture();f.books(.5,10);f.b.consider('5m',f.now());f.advance(500);f.books(.5,10);f.b.consider('5m',f.now());
  assert.equal(f.a.positions[0].shares,10);assert.equal(f.b.entryOrders[0].cancelledShares,40);
  f.advance(10);f.books(.5,100);f.b.consider('5m',f.now());assert.equal(f.a.positions[0].shares,10);
});
test('a valid signal buys UP at a 99-cent ask without a hidden price cap',()=>{
  const f=fixture();f.b.consider('5m',f.now());f.advance(500);f.books(.99);
  f.b.consider('5m',f.now());assert.equal(f.a.positions.length,1);
  assert.equal(f.a.positions[0].shares,50);assert.equal(f.a.positions[0].entryPrice,.99);
  assert.ok(Math.abs(f.a.positions[0].entryFees-.02475)<1e-8);
  assert.equal(f.a.cash,1450.47525);
  assert.equal(STRATEGY.maxAllInPrice,null);
  assert.equal(STRATEGY.maxSpread,null);
});
test('no spread or price gate: a wide 99-cent ask fills after signal and normal IOC delay',()=>{
  const f=fixture();f.b.consider('5m',f.now());f.advance(500);
  f.books(.99);f.r.quotes.UP.bestBid=.90;
  f.b.consider('5m',f.now());assert.equal(f.a.positions.length,1);
  assert.equal(f.a.positions[0].entryPrice,.99);assert.equal(f.a.positions[0].shares,50);
  assert.equal(f.b.entryOrders[0].actualLatencyMs,500);
});
test('affordable cash limits fill quantity rather than imposing an arbitrary minimum share count',()=>{
  const f=fixture();f.b.consider('5m',f.now());f.advance(500);f.books(.8);
  f.a.cash=.1;f.b.consider('5m',f.now());assert.equal(f.a.positions.length,1);
  assert.ok(f.a.positions[0].shares>0&&f.a.positions[0].shares<50);
  assert.equal(f.b.entryOrders[0].status,'IOC_PARTIAL');
  f.books(.8,100);f.b.consider('5m',f.now());assert.equal(f.a.positions[0].shares,.12375);
});
test('changed live structure, stale prices or a disconnected BTC feed cancels the pending request',()=>{
  for(const change of [f=>{f.feed.lastTick.price=100;},f=>{f.feed.lastTick.at-=6000;},
    f=>{f.feed.klineStatus='DISCONNECTED';},f=>{f.feed.lastTick.at+=1000;}]){
    const f=fixture();f.b.consider('5m',f.now());f.advance(500);f.books();change(f);
    f.b.consider('5m',f.now());assert.equal(f.a.positions.length,0);assert.equal(f.r.pending,null);
  }
});
for(const side of ['UP','DOWN'])for(const oracle of ['UNAVAILABLE','DISAGREES','THROWS']){
  test(`${side} can fill with Chainlink ${oracle}, but only after normal signal and execution checks`,()=>{
    const f=fixture(side);
    f.feed.alignment=()=>{if(oracle==='THROWS')throw Error('Provider offline');
      return oracle==='UNAVAILABLE'?{ready:false,reason:'No live oracle data'}:{ready:true,aligned:false};};
    f.buy();assert.equal(f.a.positions.length,1);assert.equal(f.a.positions[0].side,side);
    assert.equal(f.a.positions[0].shares,50);assert.equal(f.b.entryOrders[0].actualLatencyMs,500);
    assert.equal(f.b.snapshot().referenceAlignment.blocksEntries,false);
    assert.equal(STRATEGY.referenceAlignmentRequired,false);
  });
}
test('remaining execution block codes explain fees, cash, depth and stale-book failures',()=>{
  const scenarios=[
    ['UNKNOWN_FEES',f=>{delete f.r.market.feeSchedule;}],
    ['INSUFFICIENT_CASH',f=>{f.a.cash=0;}],
    ['INSUFFICIENT_DEPTH',f=>f.books(.5,0)],
    ['STALE_BOOK',f=>{f.r.quotes.UP.updatedAt-=4000;}]];
  for(const [code,change] of scenarios){
    const f=fixture();f.feed.alignment=()=>({ready:false});change(f);
    for(let i=0;i<10;i++)f.b.consider('5m',f.now());
    assert.equal(f.r.decision.code,code);assert.equal(f.b.entryDiagnostics.counts[code],1);
    assert.equal(f.a.positions.length,0);assert.equal(f.b.entryOrders.length,0);
  }
});
test('signal rejection counters persist and deduplicate across restarts without resetting the ledger',async()=>{
  const f=fixture();delete f.r.market.feeSchedule;f.b.consider('5m',f.now());
  let saved;f.b.ledgerStore={async save(x){saved=x;}};await f.b.flushLedger();
  const b=new FractalBot({now:f.now,feed:f.feed});b.restoreLedger(saved);
  b.records['5m'].market=f.r.market;b.records['5m'].quotes=f.r.quotes;b.consider('5m',f.now());
  assert.equal(b.entryDiagnostics.counts.UNKNOWN_FEES,1);assert.equal(b.entryDiagnostics.recent.length,1);
  assert.equal(b.accounts['5m'].cash,1500);assert.equal(b.signalLog.length,1);
});
test('old price and spread rejections are retained as prior diagnostics, not active blocks',()=>{
  const f=fixture(),saved={strategyId:STRATEGY.id,accounts:f.b.accounts,
    entryDiagnostics:{revision:'optional-chainlink-v1',since:START-3600000,
      counts:{ENTRY_COST:7,WIDE_SPREAD:2},recent:[]},entryLocks:{}};
  const b=new FractalBot({now:f.now,feed:f.feed});b.restoreLedger(saved);
  assert.equal(b.entryDiagnostics.revision,'unrestricted-valid-asks-v2');
  assert.deepEqual(b.entryDiagnostics.counts,{});
  assert.equal(b.entryDiagnostics.priorRevisions[0].counts.ENTRY_COST,7);
  assert.equal(b.accounts['5m'].cash,1500);
});
test('first 30 seconds, after 195 seconds, stale signals and unknown fees skip',()=>{
  for(const change of [f=>f.at(START+29000),f=>f.at(START+196000),
    f=>f.at(START+90000),f=>{delete f.r.market.feeSchedule;},f=>{f.a.cash=0;}]){
    const f=fixture();change(f);f.books();f.b.consider('5m',f.now());
    assert.equal(f.r.pending,null);assert.equal(f.a.positions.length,0);
  }
});
test('TP retains synthetic $1 accounting and cannot unlock a second entry, including across restart',()=>{
  const f=fixture();f.buy();f.advance(10);f.books(1);f.r.quotes.UP.bestBid=.99;
  f.b.consider('5m',f.now());assert.equal(f.a.history[0].payout,50);assert.equal(f.a.history[0].pnl,24.375);
  assert.equal(f.a.cash,1524.375);
  const saved={strategyId:STRATEGY.id,accounts:f.b.accounts,entryLocks:f.b.entryLocks};
  const restored=new FractalBot({now:f.now,feed:f.feed});restored.restoreLedger(saved);
  restored.records['5m'].market=f.r.market;restored.records['5m'].quotes=f.r.quotes;
  restored.consider('5m',f.now());assert.equal(restored.accounts['5m'].positions.length,0);
  assert.equal(restored.records['5m'].pending,null);
});
test('SL fills only available bids and final remaining shares settle only on official resolution',async()=>{
  const f=fixture();f.buy();f.advance(10);f.books(.02);
  f.r.quotes.UP.bestBid=.01;f.r.quotes.UP.bids=[{price:.01,size:20}];
  f.b.consider('5m',f.now());assert.equal(f.a.positions[0].shares,30);
  assert.equal(f.a.positions[0].exitFees,0);assert.equal(f.a.positions[0].proceeds,.2);
  f.at(START+300001);
  f.b.data={getMarket:async()=>({id:'m1'}),resolvedWinner:()=>null};
  await f.b.settle(f.now());assert.equal(f.a.positions.length,1);
  f.advance(11000);f.b.data.resolvedWinner=()=> 'UP';
  await f.b.settle(f.now());assert.equal(f.a.positions.length,0);
  assert.equal(f.a.history[0].payout,30.2);assert.ok(Math.abs(f.a.history[0].pnl-4.575)<1e-8);
});
test('legacy migration keeps cash, history, active positions and reset metadata; disables all box behavior',()=>{
  const f=fixture();f.buy();
  const saved={strategyId:LEGACY_ID,accounts:structuredClone(f.b.accounts),tradeSequence:100,
    ledgerReset:{at:START-1000},boxState:{UP:{paused:true}},boxWindows:{[START]:{orders:{UP:{status:'SCHEDULED'}}}}};
  const b=new FractalBot({now:f.now,feed:f.feed});b.restoreLedger(saved);
  assert.deepEqual(b.accounts,saved.accounts);assert.deepEqual(b.ledgerReset,saved.ledgerReset);
  assert.equal(b.entryLocks[String(START)].status,'FILLED');
  assert.equal(b.boxState,undefined);assert.equal(b.boxWindows,undefined);
  assert.equal(b.strategyMigration.preservedOpen,1);
  assert.equal(b.snapshot().strategy.id,STRATEGY.id);
  assert.equal(b.snapshot().strategy.removed.includes('ten-window'),true);
  const corrupt=structuredClone(saved);corrupt.accounts['5m'].cash+=1;
  assert.throws(()=>new FractalBot({feed:f.feed}).restoreLedger(corrupt),/cash reconciliation/);
});
test('unfilled requests are cancelled on restart without freeing the window entry lock',()=>{
  const f=fixture();f.b.consider('5m',f.now());
  const b=new FractalBot({now:f.now,feed:f.feed});
  b.restoreLedger({strategyId:STRATEGY.id,accounts:f.b.accounts,entryLocks:f.b.entryLocks});
  assert.equal(b.entryLocks[String(START)].status,'CANCELLED');
});

test('failed migration backup cannot flush or replace the preserved paper history',async()=>{
  const {restoreOrResetLedger}=require('../index');
  let restored=false,saved=false;
  const b={ledgerStore:{archive:async()=>{throw Error('backup failed');}},
    restoreLedger(){restored=true;},async flushLedger(){saved=true;}};
  await assert.rejects(restoreOrResetLedger(b,{strategyId:LEGACY_ID},STRATEGY.id),/backup failed/);
  assert.equal(restored,false);assert.equal(saved,false);
});

test('requested reset archives either legacy or current strategy and starts $1500 with no old positions, orders or signals',async()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const Store=require('../paper-ledger-store');
  const {restoreOrResetLedger,HISTORY_RESET_REQUEST_ID}=require('../index');
  for(const id of [LEGACY_ID,STRATEGY.id]){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fractal-reset-'));
    try{
      const f=fixture();f.buy();
      const old={strategyId:id,accounts:structuredClone(f.b.accounts),entryLocks:f.b.entryLocks,
        entryOrders:f.b.entryOrders,signalLog:f.b.signalLog};
      const store=new Store(path.join(dir,'ledger.json'));await store.save(old);
      const b=new FractalBot({now:f.now,feed:f.feed,ledgerStore:store});
      assert.equal(await restoreOrResetLedger(b,old,STRATEGY.id),'reset');
      assert.equal(b.accounts['5m'].cash,1500);assert.equal(b.accounts['5m'].positions.length,0);
      assert.equal(b.accounts['5m'].history.length,0);assert.equal(b.entryOrders.length,0);assert.equal(b.signalLog.length,0);
      assert.equal(b.ledgerReset.archivedOpen,1);assert.equal(b.historyResetRequestId,HISTORY_RESET_REQUEST_ID);
      assert.equal(b.entryLocks[String(START)].status,'RESET_GUARD');
      const files=fs.readdirSync(dir).filter(n=>n.includes('.archive-'));
      assert.equal(files.length,1);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,files[0]),'utf8')),JSON.parse(JSON.stringify(old)));
      const again=new FractalBot({now:f.now,feed:f.feed,ledgerStore:store});
      assert.equal(await restoreOrResetLedger(again,store.load(),STRATEGY.id),'restored');
      assert.equal(again.ledgerReset.at,b.ledgerReset.at);
      assert.equal(fs.readdirSync(dir).filter(n=>n.includes('.archive-')).length,1);
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  }
});

test('fresh trades after a requested reset survive restart instead of being erased again',async()=>{
  const {restoreOrResetLedger,HISTORY_RESET_REQUEST_ID}=require('../index');
  const f=fixture();f.buy();f.advance(10);f.books(1);f.r.quotes.UP.bestBid=.99;f.b.consider('5m',f.now());
  const saved={strategyId:STRATEGY.id,historyResetRequestId:HISTORY_RESET_REQUEST_ID,
    accounts:f.b.accounts,entryLocks:f.b.entryLocks,ledgerReset:{at:START,requestId:HISTORY_RESET_REQUEST_ID}};
  let archived=0,flushed;
  const b=new FractalBot({now:f.now,feed:f.feed,
    ledgerStore:{async archive(){archived++;throw Error('Must not reset again');},async save(x){flushed=x;}}});
  assert.equal(await restoreOrResetLedger(b,saved,STRATEGY.id),'restored');
  assert.equal(archived,0);assert.equal(b.accounts['5m'].cash,1524.375);
  assert.equal(b.accounts['5m'].history.length,1);assert.equal(flushed.accounts['5m'].history.length,1);
});
