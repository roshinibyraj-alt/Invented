'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {DualTakerBot:DualBoxBot,STRATEGY}=require('../dual-taker-bot');
const startServer=require('../server');
test('live HTTP exposes dual-box state, health and black mobile dashboard',async t=>{
 const bot=new DualBoxBot({feed:{snapshot:()=>({})}});bot.status='RUNNING';
 const server=startServer(bot,0);await new Promise(r=>server.once('listening',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const url='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(url+'/api/healthz')).status,200);
 const state=await(await fetch(url+'/api/state')).json();
 assert.equal(state.strategy.id,STRATEGY.id);
 assert.equal(state.boxes.UP.baseShares,100);assert.equal(state.boxes.DOWN.paused,false);
 const html=await(await fetch(url)).text();
 assert.match(html,/dual-box-taker-v9/);assert.match(html,/background:#000/);
 assert.match(html,/viewport/);assert.match(html,/PAPER ONLY/);
 assert.ok(html.indexOf('id="boxes"')<html.indexOf('id="paper-account"'));
 const nodes=new Map();
 const context=vm.createContext({document:{getElementById:id=>{
   if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',style:{}});
   return nodes.get(id);
 }},fetch:async()=>({ok:true,json:async()=>state}),setTimeout(){},setInterval(){},Date,console});
 vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context);
 await new Promise(r=>setImmediate(r));
 assert.match(nodes.get('boxes').innerHTML,/UP/);assert.match(nodes.get('boxes').innerHTML,/DOWN/);
 assert.match(nodes.get('account').innerHTML,/1,500/);
 assert.match(nodes.get('history').innerHTML,/No closed trades/);
 bot.status='ERROR';assert.equal((await fetch(url+'/api/healthz')).status,503);
});
