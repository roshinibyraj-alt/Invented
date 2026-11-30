'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {fixture}=require('./helpers/fractal-fixtures.cjs');
const startServer=require('../server');
test('live HTTP exposes fractal state, health and a black mobile dashboard with one-minute candles',async t=>{
 const {b:bot}=fixture();bot.status='RUNNING';
 const server=startServer(bot,0);await new Promise(r=>server.once('listening',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const url='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(url+'/api/healthz')).status,200);
 const state=await(await fetch(url+'/api/state')).json();
 assert.equal(state.strategy.id,'invented-btc5m-fractal1m-v11');
 assert.equal(state.strategy.interval,'1m');assert.equal(state.strategy.maxEntriesPerWindow,1);
 assert.equal(state.strategy.referenceAlignmentRequired,false);
 assert.equal(state.strategy.maxAllInPrice,null);
 assert.equal(state.strategy.maxSpread,null);
 assert.equal(state.boxes,undefined);
 const html=await(await fetch(url)).text();
 assert.match(html,/One-minute fractal lab/);assert.match(html,/color-scheme:dark/);
 assert.match(html,/id="btcChart"/);assert.match(html,/confirmedAt/);assert.match(html,/viewport/);
 assert.match(html,/two later candles close/);assert.match(html,/synthetic \$1\/share/);
 const nodes=new Map(),node=id=>{
   if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',style:{},clientWidth:390,
     value:'30',setAttribute(){},addEventListener(){}});
   return nodes.get(id);
 };
 const context=vm.createContext({document:{getElementById:node},window:{addEventListener(){}},
   fetch:async()=>({ok:true,json:async()=>state}),AbortSignal,setInterval(){},Date,console});
 vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context);
 await new Promise(r=>setImmediate(r));
 assert.match(node('btcChart').innerHTML,/data-candle/);assert.match(node('btcChart').innerHTML,/data-fractal/);
 assert.doesNotMatch(node('btcChart').innerHTML,/NaN|Infinity/);
 assert.match(node('cash').textContent,/1,500/);assert.match(node('history').innerHTML,/No closed trades/);
 const fresh=structuredClone(state);fresh.historyResetRequestId='requested-reset';
 fresh.ledgerReset={at:state.now,archiveFile:'ledger-backup.json'};
 context.render(fresh);
 assert.match(node('accountTitle').textContent,/fresh start/);
 assert.match(node('historyStatus').textContent,/Previous ledger archived/);
 assert.match(node('legacyNote').textContent,/only trades since the requested reset/);
 assert.match(node('oracleAdvisory').textContent,/does NOT block entries/);
 const blocked=structuredClone(fresh);
 blocked.markets['5m'].decision={action:'SKIP',code:'ENTRY_COST',reason:'All-in cost above cap'};
 blocked.entryDiagnostics={since:state.now,counts:{ENTRY_COST:1},recent:[
   {at:state.now,side:'UP',setup:'BREAKOUT',code:'ENTRY_COST',reason:'All-in cost above cap'}]};
 context.render(blocked);
 assert.match(node('entryBlock').textContent,/ENTRY_COST/);
 assert.match(node('rejectionCounts').innerHTML,/ENTRY_COST: 1/);
 assert.match(node('recentRejections').innerHTML,/All-in cost above cap/);
 bot.status='ERROR';assert.equal((await fetch(url+'/api/healthz')).status,503);
});
