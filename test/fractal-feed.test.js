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
test('missing oracle seconds, stale data and wrong-window references make informational alignment unready',()=>{
  for(const change of [f=>{f.chainlink=[];},f=>{f.chainlink.splice(10,8);},
    f=>{f.lastTick.at-=6000;},f=>{f.lastTick.at+=100;},
    f=>{f.klineStatus='DISCONNECTED';},f=>{f.reference.start-=300000;}]){
    const f=ready();change(f);assert.equal(f.alignment({start:START},'UP',2).ready,false);
  }
});

class FakeSocket{
  static instances=[];
  constructor(){this.listeners={};this.readyState=0;this.sent=[];this.closeCalls=0;FakeSocket.instances.push(this);}
  addEventListener(name,fn){(this.listeners[name]||=[]).push(fn);}
  emit(name,data){for(const fn of this.listeners[name]||[])fn(data);}
  open(){this.readyState=1;this.emit('open');}
  send(data){this.sent.push(data);}
  close(){this.closeCalls++;this.readyState=3;this.emit('close');}
  price(at){this.emit('message',{data:JSON.stringify({topic:'crypto_prices_chainlink',
    payload:{symbol:'btc/usd',timestamp:at,value:100}})});}
}
function recoveryFixture(t){
  let now=START;
  const f=new Feed({now:()=>now,WebSocketImpl:FakeSocket});
  f.chainlink=[{at:START-3600000,price:100}];f.closed=false;f.connect();
  t.after(()=>f.stop());
  return {f,ws:f.socket,advance(ms){now+=ms;},now:()=>now};
}
test('a fresh connection gets a full 60s bootstrap grace despite an hours-old previous sample',t=>{
  const x=recoveryFixture(t);x.ws.open();
  x.advance(5000);x.f.chainlinkHeartbeat(x.ws);assert.equal(x.ws.closeCalls,0);
  x.advance(54000);x.f.chainlinkHeartbeat(x.ws);assert.equal(x.ws.closeCalls,0);
  x.advance(1000);x.f.chainlinkHeartbeat(x.ws);
  assert.equal(x.ws.closeCalls,1);assert.equal(x.f.socketStatus,'DISCONNECTED');
  assert.equal(x.f.chainlinkNextRetryAt,x.now()+2000);
  assert.equal(x.f.snapshot().chainlink.dataStatus,'STALE');
});
test('silent retries back off to 30s and a fresh received price resets the backoff',t=>{
  const x=recoveryFixture(t);
  for(const delay of [2000,4000,8000,16000,30000,30000]){
    const ws=x.f.socket;ws.open();x.advance(60000);x.f.chainlinkHeartbeat(ws);
    assert.equal(x.f.chainlinkNextRetryAt,x.now()+delay);
    x.f.connect();
  }
  const ws=x.f.socket;ws.open();ws.price(x.now());
  assert.equal(x.f.chainlinkRetryAttempts,0);assert.equal(x.f.socketError,null);
  assert.equal(x.f.snapshot().chainlink.dataStatus,'LIVE');
  x.advance(20001);x.f.chainlinkHeartbeat(ws);
  assert.equal(x.f.chainlinkNextRetryAt,x.now()+2000);
});
test('connecting sockets time out, stale socket callbacks are ignored, and stopping cancels recovery',t=>{
  const x=recoveryFixture(t),old=x.ws;
  x.advance(20000);x.f.chainlinkHeartbeat(old);assert.equal(old.closeCalls,1);
  x.f.connect();const current=x.f.socket;
  old.open();old.price(x.now());assert.equal(x.f.socket,current);
  assert.notEqual(x.f.chainlink.at(-1).at,x.now());
  x.f.stop();assert.equal(x.f.chainlinkNextRetryAt,null);
  assert.equal(x.f.closed,true);assert.equal(x.f.socket,null);
});
test('old bootstrap prices and non-price acknowledgements do not pretend a connection received fresh data',t=>{
  const x=recoveryFixture(t);x.ws.open();x.f.chainlinkRetryAttempts=3;
  x.ws.price(x.now()-60000);
  assert.equal(x.f.chainlinkReceivedAt,null);assert.equal(x.f.chainlinkRetryAttempts,3);
  x.f.chainlink=[{at:x.now(),price:100}];
  x.ws.emit('message',{data:'{}'});
  assert.equal(x.f.chainlinkReceivedAt,null);assert.equal(x.f.chainlinkRetryAttempts,3);
  x.advance(1000);x.ws.price(x.now());
  assert.equal(x.f.chainlinkReceivedAt,x.now());assert.equal(x.f.chainlinkRetryAttempts,0);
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
