'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const S=require('../fractal-selector');
const {START,barsFor}=require('./helpers/fractal-fixtures.cjs');
for(const setup of ['BREAKOUT','RETEST','FAILED_BREAKOUT'])for(const side of ['UP','DOWN']){
  test(`${setup} ${side} is selected only from confirmed closed-candle structure`,()=>{
    const signal=S.evaluate(barsFor(setup,side),START+60001);
    assert.equal(signal.setup,setup,JSON.stringify(signal));
    assert.equal(signal.side,side);assert.equal(signal.action,side);
    assert.ok(signal.level.confirmedAt<=START);
    assert.equal(signal.at,START+60000);
    assert.ok(signal.buffer>=2);
  });
}
test('a middle-candle fractal appears only after both right-hand candles CLOSE',()=>{
  const c=barsFor().slice(33,38);
  c[4].closed=false;
  assert.equal(S.fractals(c,START+60001).length,0);
  c[4].closed=true;
  const f=S.fractals(c,START+60001).find(f=>f.type==='HIGH');
  assert.equal(f.time,c[2].openTime);
  assert.equal(f.confirmedAt,c[4].closeTime+1);
  assert.equal(S.fractals(c,c[4].closeTime).length,0);
});
test('equal highs/lows do not qualify; duplicate candles and invalid future data cannot add confirmation bars',()=>{
  const c=barsFor().slice(0,5);
  assert.equal(S.fractals(c,START).length,0);
  const high=barsFor().slice(33,38);
  assert.equal(S.completed([...high,high[0]],START+60001).length,5);
  high[4].openTime+=60000;high[4].closeTime+=60000;
  assert.equal(S.fractals(high,START+60001).length,0);
});
test('missing minutes, stale trigger candles and insufficient history skip',()=>{
  assert.equal(S.evaluate(barsFor().slice(0,20),START+60001).action,'SKIP');
  const gap=barsFor();gap.splice(25,1);
  assert.match(S.evaluate(gap,START+60001).reason,/gaps/);
  assert.equal(S.evaluate(barsFor(),START+81000).action,'SKIP');
});
test('a fractal confirmed only by the trigger candle is unavailable for that trigger',()=>{
  const c=barsFor();c[37].high=150;
  const result=S.evaluate(c,START+60001);
  assert.equal(result.action,'SKIP');
});
test('a previously broken level does not repeatedly generate breakout entries',()=>{
  const c=barsFor();c[38].close=114;c[38].high=115;c[39].open=114;c[39].low=113;c[39].close=114.5;
  const result=S.evaluate(c,START+60001);
  assert.equal(result.action,'SKIP');
});
