'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
test('real process archives the old ledger, resets once, and preserves the reset marker across restarts',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'price-recovery-start-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'ledger.json');
  fs.writeFileSync(path.join(dir,'trigger-price-shadow.json'),JSON.stringify({mode:'SHADOW_ONLY',history:[{id:'old-shadow'}]}));
 const now=Date.now(),start=Math.floor(now/300000)*300000-300000;
  const p={id:'legacy-trade-preserved',strategyId:'invented-btc5m-wick-reclaim-opposite-v2',
  side:'UP',windowStart:start,windowEnd:start+300000,timeframe:'5m',
  shares:100,initialShares:100,cost:50,initialCost:50,entryPrice:.5,
  entryFees:1.25,exitFees:0,fees:1.25,proceeds:100,payout:100,pnl:48.75,
  feeRate:0,feeExponent:1,openedAt:start+1000,closedAt:now-1000,status:'TAKE_PROFIT'};
 fs.writeFileSync(file,JSON.stringify({strategyId:p.strategyId,
  ledgerReset:{at:1234},accounts:{'5m':{initialCapital:1500,cash:1548.75,
   positions:[],history:[p],equityCurve:[]}}}));
 let resetAt=null;
 for(let run=0;run<2;run++){
 const portServer=net.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));
 const port=portServer.address().port;await new Promise(r=>portServer.close(r));
 const child=spawn(process.execPath,['index.js'],{cwd:path.join(__dirname,'..'),
  env:{PATH:process.env.PATH,PORT:String(port),PAPER_LEDGER_PATH:file,LIVE_TRADING:'false'},stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
 t.after(()=>{if(child.exitCode==null)child.kill('SIGKILL');});
 let state;
 for(let i=0;i<60;i++){
  if(child.exitCode!=null)throw Error('Process exited: '+output);
  try{const r=await fetch('http://127.0.0.1:'+port+'/api/state');if(r.ok){state=await r.json();break;}}catch{}
  await new Promise(r=>setTimeout(r,50));
 }
 assert.ok(state,'HTTP startup timed out: '+output);
    assert.equal(state.strategy.id,'invented-btc5m-shadow-two-stop-gate-v1');
   assert.equal(Object.hasOwn(state,'triggerPriceShadow'),false);
   assert.equal(Object.hasOwn(state,'shadowCutoffComparison'),false);
   assert.equal(fs.existsSync(path.join(dir,'trigger-price-shadow.json')),false);
  assert.equal(state.accounts['5m'].cash,5000);assert.equal(state.accounts['5m'].initialCapital,5000);assert.equal(state.accounts['5m'].totalClosed,0);
 assert.equal(state.accounts['5m'].history.length,0);
  assert.equal(state.historyResetRequestId,require('../index').PRICE_RECOVERY_RESET_REQUEST_ID);
 assert.equal(state.ledgerReset.archivedClosed,1);
  assert.match(state.ledgerReset.archiveFile,/archive-/);
 if(run===0)resetAt=state.ledgerReset.at;
 assert.equal(state.ledgerReset.at,resetAt);
 assert.equal(state.accounts['5m'].positions.length,0);
    assert.equal(state.strategy.version,1);
  assert.equal(state.strategy.observationMs,60000);
   assert.equal(state.strategy.triggerPrice,0.70);
   assert.equal(state.strategy.triggerMaxPrice,0.73);
  assert.equal(state.strategy.sharesPerEntry,200);
   assert.equal(state.strategy.marketBuyPriceCap,null);
    assert.equal(state.strategy.stopLossTrigger,0.30);
    assert.equal(state.strategy.maxFlipsPerWindow,1);
    assert.equal(state.strategy.recoveryTargetNetProfit,10);
  assert.equal(state.strategy.takeProfitLimitPrice,0.99);
   assert.equal(state.strategy.maxEntriesPerWindow,2);
    assert.equal(state.strategy.liveTradingEnabled,false);
    assert.equal(state.strategy.shadowStopLossesRequired,2);
    assert.equal(state.strategy.paperTradeWindowsAfterQualification,1);
    assert.equal(state.strategy.afterPaperTradeMode,'SHADOW');
    assert.equal(state.executionMode,'SHADOW');
    assert.equal(state.modeCycle.activeMode,'SHADOW');
    assert.equal(state.modeCycle.nextWindowMode,'SHADOW');
    assert.equal(state.shadowAccount.initialCapital,5000);
    assert.equal(state.shadowAccount.history.length,0);
   assert.match(state.strategy.entryRule,/place no orders in the first 60 seconds/i);
   assert.match(state.strategy.entryRule,/first side whose fresh best ask is in the \$0\.70–\$0\.73 band/i);
    assert.match(state.strategy.exitRule,/full-position market-sell FOK stop/i);
    assert.match(state.strategy.exitRule,/opposite side once with a dynamically sized no-cap market FOK/i);
     assert.match(state.strategy.executionRule,/no-floor market-sell FOK/i);
  assert.match(state.strategy.executionRule,/PAPER ONLY/i);
 assert.equal(fs.readdirSync(dir).filter(n=>n.includes('.archive-')).length,1);
 assert.equal(JSON.parse(fs.readFileSync(file)).strategyId,state.strategy.id);
 assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file)),'triggerPriceShadow'),false);
 child.kill('SIGTERM');
 await new Promise(r=>child.once('exit',r));
 }
});
