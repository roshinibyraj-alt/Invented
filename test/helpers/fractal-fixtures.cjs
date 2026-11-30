'use strict';
const START=1800000000000;
function barsFor(setup='BREAKOUT',side='UP',end=START+60000){
  const c=Array.from({length:40},(_,i)=>({openTime:end-(40-i)*60000,
    closeTime:end-(40-i)*60000+59999,open:100,high:101,low:99,close:100,volume:10,closed:true}));
  const set=(i,o,h,l,cl)=>Object.assign(c[i],{open:o,high:h,low:l,close:cl});
  if(setup==='BREAKOUT'){
    set(35,104,110,103,105);set(36,105,108,104,106);set(37,106,109,105,107);
    set(38,107,109,106,108);set(39,108,115,107,114);
  }else if(setup==='RETEST'){
    set(34,104,110,103,105);set(35,105,108,104,106);set(36,106,109,105,107);
    set(37,107,115,106,114);set(38,114,116,113,115);set(39,113,116,111,114.5);
  }else{
    set(34,100,101,96,100);set(39,100,102,93,101);
  }
  return side==='UP'?c:c.map(x=>({...x,open:200-x.open,high:200-x.low,low:200-x.high,close:200-x.close}));
}
function fixture(side='UP'){
  const {FractalBot}=require('../../fractal-bot');
  let now=START+60001;
  const feed={klineStatus:'CONNECTED',candles:barsFor('BREAKOUT',side),lastTick:{at:now,price:side==='UP'?114:86},
    alignment:()=>({ready:true,aligned:true,estimatedTwap:side==='UP'?103:97,reference:100}),
    snapshot(){return {candles:this.candles,fractals:require('../../fractal-selector').fractals(this.candles,now),status:'CONNECTED'};},
    async refreshHistory(){},async refreshReference(){},start(){},stop(){}};
  const b=new FractalBot({now:()=>now,feed}),r=b.records['5m'],a=b.accounts['5m'];
  r.market={id:'m1',slug:'test',title:'BTC Up or Down',start:START,end:START+300000,
    tokens:{UP:'up-token',DOWN:'down-token'},feeSchedule:{rate:.05,exponent:1},raw:{}};
  function books(ask=.5,size=100,exchangeAt=now){
    for(const side of ['UP','DOWN'])r.quotes[side]={tokenId:r.market.tokens[side],updatedAt:now,exchangeAt,
      bestAsk:ask,bestBid:ask-.01,asks:[{price:ask,size}],bids:[{price:ask-.01,size:1000}]};
  }
  books();
  return {b,r,a,feed,books,now:()=>now,at(t){now=t;feed.lastTick.at=t;},advance(ms){now+=ms;feed.lastTick.at=now;},
    buy(){b.consider('5m',now);now+=500;feed.lastTick.at=now;books();b.consider('5m',now);}};
}
module.exports={START,barsFor,fixture};
