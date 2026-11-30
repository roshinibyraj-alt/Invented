'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Feed=require('../fractal-feed');
const {START,barsFor}=require('./helpers/fractal-fixtures.cjs');
function ready(){
  const now=START+60000,f=new Feed({now:()=>now});
  f.reference={start:START,price:100};f.klineStatus='CONNECTED';f.lastTick={at:now,price:104};
  f.chainlink=Array.from({length:60},(_,i)=>({at:now-(59-i)*1000,price:103}));
  return f;
}
test('reference alignment is a labelled derived estimate, not an official current TWAP or probability',()=>{
  const f=ready(),a=f.alignment({start:START},'UP',2);
  assert.equal(a.ready,true);assert.equal(a.aligned,true);assert.equal(a.estimatedTwap,103);
  assert.equal(a.officialCurrentTwap,false);assert.equal(a.source,'DERIVED_60S_CHAINLINK_ESTIMATE');
  assert.equal(f.alignment({start:START},'DOWN',2).aligned,false);
});
test('missing oracle seconds, stale websocket data, future ticks and wrong-window references block entries',()=>{
  for(const change of [f=>{f.chainlink=[];},f=>{f.chainlink.splice(10,8);},
    f=>{f.lastTick.at-=6000;},f=>{f.lastTick.at+=100;},
    f=>{f.klineStatus='DISCONNECTED';},f=>{f.reference.start-=300000;}]){
    const f=ready();change(f);assert.equal(f.alignment({start:START},'UP',2).ready,false);
  }
});
test('closed candles cannot be replaced by a forming candle; invalid OHLC is rejected',()=>{
  const f=ready(),c=barsFor()[0];
  assert.equal(f.merge(c),true);
  assert.equal(f.merge({...c,closed:false,close:c.close+.1}),false);
  assert.equal(f.merge({...c,high:c.low-1}),false);
  assert.equal(f.candles[0].closed,true);
});
test('one-minute REST warmup never makes a stale WebSocket price tradeable',async()=>{
  const f=ready();f.klineStatus='WAITING';f.lastTick=null;
  f.json=async()=>barsFor().map(c=>[c.openTime,c.open,c.high,c.low,c.close,c.volume,c.closeTime]);
  await f.refreshHistory();
  assert.equal(f.candles.length,40);
  assert.equal(f.alignment({start:START},'UP',2).ready,false);
});
test('official opening reference rejects unsupported settlement rules',async()=>{
  const f=ready();f.reference=null;f.json=async()=>({openPrice:100,timestamp:START+1000});
  await f.refreshReference({start:START,end:START+300000,raw:{description:'Other exchange closing price'}});
  assert.equal(f.reference,null);assert.match(f.referenceError,/Unsupported/);
});
