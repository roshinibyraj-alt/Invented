'use strict';
const finite = Number.isFinite;
const CONFIG = Object.freeze({ interval: '1m', leftBars: 2, rightBars: 2,
  minCandles: 35, maxLevelAgeMs: 15 * 60000, maxSignalAgeMs: 20000,
  atrPeriod: 14, fastEMA: 9, slowEMA: 21, trendATR: .15, bufferATR: .10,
  minBufferUsd: 2, entryStartSeconds: 30, entryEndSeconds: 195,
  maxSpread: .03, maxAllInPrice: .65, targetShares: 50, maxEntriesPerWindow: 1 });
function valid(c) {
  return c && [c.openTime,c.closeTime,c.open,c.high,c.low,c.close].every(finite)
    && c.openTime % 60000 === 0 && c.closeTime === c.openTime + 59999
    && c.low > 0 && c.low <= Math.min(c.open,c.close)
    && c.high >= Math.max(c.open,c.close);
}
function completed(candles, now) {
  return [...new Map((candles || []).filter(c => valid(c) && c.closed !== false && c.closeTime < now)
    .map(c => [c.openTime,c])).values()].sort((a,b) => a.openTime-b.openTime);
}
function fractals(candles, now) {
  const c=completed(candles,now), result=[];
  for(let i=2;i<c.length-2;i++){
    const five=c.slice(i-2,i+3);
    if(five.some((x,j)=>j&&x.openTime-five[j-1].openTime!==60000))continue;
    const center=c[i],others=five.filter((_,j)=>j!==2);
    const common={time:center.openTime,confirmedAt:c[i+2].closeTime+1};
    if(others.every(x=>center.high>x.high))result.push({...common,type:'HIGH',price:center.high});
    if(others.every(x=>center.low<x.low))result.push({...common,type:'LOW',price:center.low});
  }
  return result;
}
function ema(values, period) {
  return values.reduce((v,x,i)=>i===0?x:v+(2/(period+1))*(x-v),0);
}
function evaluate(candles, now) {
  const c=completed(candles,now);
  const skip=reason=>({action:'SKIP',reason,at:now});
  if(c.length<CONFIG.minCandles)return skip('Warming up: at least 35 completed one-minute candles are required.');
  const tail=c.slice(-35);
  if(tail.some((x,i)=>i&&x.openTime-tail[i-1].openTime!==60000))
    return skip('One-minute candle history has gaps; no invented candles.');
  const last=c.at(-1),prev=c.at(-2),at=last.closeTime+1;
  if(now-at>CONFIG.maxSignalAgeMs)return skip('No fresh closed-candle signal; waiting for the next minute close.');
  const tr=c.slice(-14).map((x,i)=>Math.max(x.high-x.low,
    Math.abs(x.high-c[c.length-15+i].close),Math.abs(x.low-c[c.length-15+i].close)));
  const atr=tr.reduce((a,b)=>a+b,0)/14;
  const fast=ema(c.map(x=>x.close),9),slow=ema(c.map(x=>x.close),21);
  const buffer=Math.max(2,atr*.1),trending=Math.abs(fast-slow)>atr*.15;
  const levels=fractals(c,now).filter(f=>f.confirmedAt<=last.openTime
    && at-f.confirmedAt<=CONFIG.maxLevelAgeMs);
  const high=levels.filter(f=>f.type==='HIGH').at(-1),low=levels.filter(f=>f.type==='LOW').at(-1);
  const candidates=[];
  for(const [side,level,direction] of [['UP',high,1],['DOWN',low,-1]]){
    if(!level||!trending||(fast-slow)*direction<=0)continue;
    const cross=(prev.close-level.price)*direction<=buffer
      &&(last.close-level.price)*direction>buffer;
    if(cross)candidates.push({setup:'BREAKOUT',side,level});
    const brokeRecently=c.slice(-4,-1).some((x,i,rows)=>{
      const index=c.indexOf(x),before=c[index-1];
      return level.confirmedAt<=x.openTime&&before
        &&(before.close-level.price)*direction<=buffer
        &&(x.close-level.price)*direction>buffer;
    });
    const touched=side==='UP'?last.low<=level.price+buffer:last.high>=level.price-buffer;
    if(brokeRecently&&touched&&(prev.close-level.price)*direction>buffer
      &&(last.close-level.price)*direction>buffer&&(last.close-last.open)*direction>0)
      candidates.push({setup:'RETEST',side,level});
  }
  if(!trending){
    if(low&&last.low<low.price-buffer&&last.close>low.price+buffer&&last.close>last.open)
      candidates.push({setup:'FAILED_BREAKOUT',side:'UP',level:low});
    if(high&&last.high>high.price+buffer&&last.close<high.price-buffer&&last.close<last.open)
      candidates.push({setup:'FAILED_BREAKOUT',side:'DOWN',level:high});
  }
  const context={at,atr,buffer,fastEMA:fast,slowEMA:slow,regime:trending?'TREND':'RANGE',high,low};
  if(new Set(candidates.map(x=>x.side)).size>1)return {...skip('Conflicting UP and DOWN setups; skip.'),...context};
  const signal=candidates.find(x=>x.setup==='RETEST')||candidates[0];
  if(!signal)return {...skip('No confirmed fractal breakout, retest or failed-breakout setup.'),...context};
  return {...context,...signal,action:signal.side,price:last.close,
    id:`${at}-${signal.setup}-${signal.side}-${signal.level.time}`,
    reason:`${signal.setup} ${signal.side}: confirmed ${signal.level.type.toLowerCase()} fractal at ${signal.level.price.toFixed(2)}.`};
}
module.exports={CONFIG,valid,completed,fractals,evaluate};
