'use strict';
const { DualBoxBot } = require('./dual-box-bot');
const { ProbabilityBot } = require('./probability-bot');
const SIDES = ['UP', 'DOWN'], EPS = 1e-6, LATENCY = 500, BASE_SHARES = 100, PROFIT_TARGET = 300;
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-dual-box-taker-adaptive-v10',
  name: 'BTC 5m · Window-open taker boxes', version: 10, mode: 'PAPER', timeframes: ['5m'],
  orderType: 'TAKER_IOC', baseShares: BASE_SHARES, submissionLatencyMs: LATENCY,
  entryWindowSeconds: 10, reviewWindows: 10, profitTarget: PROFIT_TARGET,
  takeProfitBid: .99, takeProfitAccountingPrice: 1, stopLossBid: .01,
  fees: 'Entry taker fees use the official market fee schedule; exit fee debits remain zero by user instruction.',
  rebate: 'No maker rebate is accrued on taker buys. No taker rebate is assumed.',
  execution: 'Each active box requests a market buy at window open, waits 500 ms execution latency, then consumes a fresh ask book once. Available depth/cash can produce partial fills; unfilled remainder is cancelled, never rested or retried.',
  adaptation: 'Each box pauses once its cumulative net realized P&L reaches $300. The separate 10-window size review remains: when one block is positive and the other negative, add winner-block net profit divided by 10 in order value to the other box’s base 100 shares. Target-paused boxes stay paused; extra order value excludes fees.',
  warning: 'Paper-only simulation, not live order submission. Depth, latency, spread and entry fees are modeled; actual execution can differ. TP at $0.99 bid is credited synthetically as $1/share. Exit fees are artificially zero.',
});
const round = (x, n=8) => Number(x.toFixed(n));
const box = () => ({paused:false, profitTargetReached:false, baseShares:BASE_SHARES, extraOrderValue:0, cumulativePnl:0});
function feesFor(m) {
  if (m.feesEnabled === false) return {rate:0, exponent:1};
  const rate=m.feeSchedule?.rate, exponent=m.feeSchedule?.exponent;
  if (typeof rate!=='number'||!Number.isFinite(rate)||rate<0||rate>1
    ||typeof exponent!=='number'||!Number.isFinite(exponent)||exponent<0) return null;
  return {rate,exponent};
}
function takerPlan(q, cash, fees, extraOrderValue=0) {
  if (!q || !fees || !(cash>0) || !Number.isFinite(extraOrderValue)||extraOrderValue<0) return null;
  let shares=0,cost=0,entryFees=0,baseRemaining=BASE_SHARES,extraRemaining=extraOrderValue;
  const fills=[];
  for (const l of q.asks) {
    const unitFee=fees.rate*Math.pow(l.price*(1-l.price),fees.exponent);
    const target=baseRemaining>EPS ? baseRemaining+extraRemaining/l.price : extraRemaining/l.price;
    // Reserve five-decimal fee rounding before deciding affordable quantity.
    const affordable=Math.max(0,cash-cost-entryFees-.000005)/(l.price+unitFee);
    const n=Math.floor(Math.min(l.size,target,affordable)*1e6)/1e6;
    if(n<=EPS) continue;
    const base=Math.min(baseRemaining,n),extra=n-base;
    const fee=round(n*unitFee,5);
    baseRemaining=Math.max(0,baseRemaining-base);extraRemaining=Math.max(0,extraRemaining-extra*l.price);
    shares+=n;cost+=n*l.price;entryFees+=fee;fills.push({price:l.price,shares:n,fee});
    if(baseRemaining<=EPS&&extraRemaining<.000001)break;
  }
  if(shares<=EPS) return null;
  return {shares:round(shares,6),cost:round(cost),fees:round(entryFees,5),fills,
    entryPrice:cost/shares,baseUnfilledShares:baseRemaining,extraUnfilledValue:extraRemaining,
    complete:baseRemaining<=EPS&&extraRemaining<.000001};
}
class DualTakerBot extends DualBoxBot {
  constructor(options={}) {
    super(options);
    this.boxState={UP:box(),DOWN:box()};
    this.boundaryTimer=null;
  }
  start() { super.start(); this.scheduleBoundary(); }
  stop() { clearTimeout(this.boundaryTimer); super.stop(); }
  scheduleBoundary() {
    if(!this.running)return;
    const delay=300000-this.now()%300000+5;
    this.boundaryTimer=setTimeout(()=>{
      void this.tick();this.scheduleBoundary();
    },delay);this.boundaryTimer.unref?.();
  }
  windowFor(m) {
    const key=String(m.start);if(this.boxWindows[key])return this.boxWindows[key];
    const late=this.now()>m.start+10000;
    const w={windowStart:m.start,windowEnd:m.end,marketId:String(m.id),marketSlug:m.slug,
      skippedLate:late,completed:false,orders:{}};
    for(const side of SIDES) {
      const b=this.boxState[side];
      w.orders[side]={id:`taker-${m.start}-${side}`,strategyId:STRATEGY.id,side,
        marketId:String(m.id),marketSlug:m.slug,windowStart:m.start,windowEnd:m.end,
        orderType:'TAKER_IOC',baseShares:BASE_SHARES,extraOrderValue:b.extraOrderValue,
        status:late?'SKIPPED_LATE_START':b.paused?'PAUSED':'SCHEDULED',
        requestedAt:null,placedAt:null,filledShares:0,entryPrice:null,cost:0,fees:0,
        reason:late?'Startup/discovery missed the first 10 seconds; start next window.'
          :b.paused?'Box paused after reaching its $300 cumulative realized-profit target.':'Window-open taker request; waiting 500 ms execution latency.'};
    }
    this.boxWindows[key]=w;if(!late)this.schedulePlacement(w,this.now());this.dirty=true;return w;
  }
  // Maker trade-print fills are explicitly disabled in the taker engine.
  handleMakerTrade() {}
  updateQueueFromBook() {}
  reservedOrderCash() { return 0; }
  activateWindowOrders(start) {
    const r=this.records['5m'],m=r.market,w=this.boxWindows[String(start)],now=this.now(),a=this.accounts['5m'];
    if(!w||!m||m.start!==start||now<m.start||now>=m.end)return;
    for(const side of SIDES) {
      const o=w.orders[side];if(o.status!=='SCHEDULED'||now<o.dueAt)continue;
      o.placedAt=now;
      const q=r.quotes[side],f=feesFor(m);
      if(now>m.start+10000||m.raw?.closed||m.raw?.acceptingOrders===false) {
        o.status='SKIPPED';o.reason='Window-open execution deadline passed or market not accepting orders.';continue;
      }
      if(!this.fresh(q,m,side,now)||q.updatedAt<o.requestedAt||!f) {
        o.status='SKIPPED';o.reason=!f?'Official entry fee schedule unavailable; no fee-free assumption.'
          :'Fresh matching ask depth unavailable at execution; no retry.';continue;
      }
      const plan=takerPlan(q,a.cash,f,o.extraOrderValue);
      if(!plan) {o.status='SKIPPED';o.reason='No executable ask depth or affordable shares.';continue;}
      const p={id:`taker-${start}-${side}-${++this.tradeSequence}`,strategyId:STRATEGY.id,
        boxOrderId:o.id,boxSide:side,timeframe:'5m',marketId:m.id,marketSlug:m.slug,title:m.title,
        tokenId:m.tokens[side],side,windowStart:m.start,windowEnd:m.end,
        ...plan,initialShares:plan.shares,initialCost:plan.cost,
        entryFees:plan.fees,exitFees:0,proceeds:0,payout:0,sales:[],
        feeRate:0,feeExponent:1,entryFeeRate:f.rate,entryFeeExponent:f.exponent,
        openedAt:now,mark:null,status:'OPEN',makerRebateAccrued:0,
        entryReason:'Window-opening taker IOC buy at visible asks after 500 ms latency.',
        fillModel:'taker-visible-ask-depth',exitReason:null};
      a.cash=round(a.cash-plan.cost-plan.fees);
      a.positions.unshift(p);p.mark=this.mark(p,q,now);
      Object.assign(o,{status:plan.complete?'FILLED':'IOC_PARTIAL',filledShares:plan.shares,
        entryPrice:plan.entryPrice,cost:plan.cost,fees:plan.fees,
        baseUnfilledShares:plan.baseUnfilledShares,extraUnfilledValue:plan.extraUnfilledValue,
        actualLatencyMs:now-o.requestedAt,
        reason:`Taker ${plan.complete?'filled':'partial; remainder cancelled'}: ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)} VWAP; fee $${plan.fees.toFixed(5)}.`});
      this.log(`${side} ${o.reason}`);
    }
    this.dirty=true;this.consider('5m',now);
  }
  consider(tf,now) {
    const r=this.records[tf],m=r.market,a=this.accounts[tf];
    this.expireWindowOrders(now);
    if(!m||now<m.start||now>=m.end||m.raw?.closed||m.raw?.acceptingOrders===false)return;
    if(this.manageExits(r,a,now))return;
    if(!this.boxWindows[String(m.start)]&&Object.values(this.boxWindows)
      .filter(w=>!w.skippedLate&&!w.reviewed).length>=10){
      this.decide(r,'WAIT','Waiting for the previous 10-window block to resolve before new entries.');return;
    }
    const w=this.windowFor(m);
    this.decide(r,'WAIT',SIDES.map(side=>`${side}: ${w.orders[side].status}`).join(' · '));
  }
  closePaperPosition(p,r,a,now,status) {
    ProbabilityBot.prototype.closePaperPosition.call(this,p,r,a,now,status);
  }
  finalizeWindows(now) {
    const a=this.accounts['5m'];
    for(const w of Object.values(this.boxWindows)) {
      if(w.completed||w.skippedLate||now<w.windowEnd)continue;
      if(Object.values(w.orders).some(o=>o.status==='SCHEDULED'))continue;
      if(a.positions.some(p=>p.strategyId===STRATEGY.id&&p.windowStart===w.windowStart))continue;
      w.pnl=Object.fromEntries(SIDES.map(side=>[side,round(a.history
        .filter(p=>p.strategyId===STRATEGY.id&&p.windowStart===w.windowStart&&p.side===side)
        .reduce((sum,p)=>sum+p.pnl,0))]));
      w.completed=true;w.completedAt=now;this.boxResults.push({windowStart:w.windowStart,pnl:w.pnl,completedAt:now});
      for(const side of SIDES)this.boxState[side].cumulativePnl=round(this.boxState[side].cumulativePnl+w.pnl[side]);
      this.dirty=true;
    }
    this.updateProfitTargetPauses();
    this.reviewCompletedWindows();
  }
  updateProfitTargetPauses() {
    let changed=false;
    for(const side of SIDES) {
      const b=this.boxState[side];
      if(!b.profitTargetReached&&b.cumulativePnl>=PROFIT_TARGET) {
        b.profitTargetReached=true;
        b.paused=true;
        this.log(`${side} box paused: cumulative net realized P&L $${b.cumulativePnl.toFixed(2)} reached the $${PROFIT_TARGET} target.`);
        changed=true;
      } else if(b.profitTargetReached) {
        b.paused=true;
      }
    }
    if(changed)this.dirty=true;
    return changed;
  }
  reviewCompletedWindows() {
    const sorted=Object.values(this.boxWindows).filter(w=>!w.skippedLate).sort((a,b)=>a.windowStart-b.windowStart);
    for(;;) {
      const i=sorted.findIndex(w=>!w.reviewed);if(i<0)return;
      const block=sorted.slice(i,i+10);if(block.length<10||block.some(w=>!w.completed))return;
      const upPnl=round(block.reduce((s,w)=>s+w.pnl.UP,0)),downPnl=round(block.reduce((s,w)=>s+w.pnl.DOWN,0));
      let scaledSide=null,extraOrderValue=0;
      const targetPausedSides=SIDES.filter(side=>this.boxState[side].profitTargetReached);
      if(upPnl>0&&downPnl<0){scaledSide='DOWN';extraOrderValue=upPnl/10;}
      else if(downPnl>0&&upPnl<0){scaledSide='UP';extraOrderValue=downPnl/10;}
      else if(this.lastReview?.pausedSide&&
        this.boxState[this.lastReview.pausedSide]?.profitTargetReached&&
        (this.lastReview.pausedSide==='UP'?Math.abs(upPnl)<EPS&&downPnl<0:Math.abs(downPnl)<EPS&&upPnl<0)){
        scaledSide=this.lastReview.pausedSide==='UP'?'DOWN':'UP';
        extraOrderValue=this.boxState[scaledSide].extraOrderValue;
      }
      for(const side of SIDES){this.boxState[side].paused=this.boxState[side].profitTargetReached;
        this.boxState[side].extraOrderValue=side===scaledSide?round(extraOrderValue,6):0;}
      const pausedText=targetPausedSides.length
        ?`Keep ${targetPausedSides.join(' and ')} paused at the $${PROFIT_TARGET} target.`
        :`No box has reached the $${PROFIT_TARGET} target.`;
      const action=scaledSide
        ?`${pausedText} Set ${scaledSide} to base 100 shares plus $${extraOrderValue.toFixed(2)} extra order value.`
        :`${pausedText} No size adjustment this block.`;
      for(const w of block)w.reviewed=true;
      this.lastReview={at:this.now(),upPnl,downPnl,
        pausedSide:targetPausedSides.length===1?targetPausedSides[0]:null,pausedSides:targetPausedSides,
        scaledSide,extraOrderValue,action,
        windowStarts:block.map(w=>w.windowStart)};
      this.reviewHistory.unshift(this.lastReview);this.reviewHistory=this.reviewHistory.slice(0,100);
      this.log(`Taker 10-window size review: ${action}`);this.dirty=true;
    }
  }
  restoreLedger(saved) {
    if(saved.strategyId!==STRATEGY.id)throw Error('Wrong taker ledger.');
    super.restoreLedger(saved);
    for(const side of SIDES)this.boxState[side]={...box(),...this.boxState[side]};
    this.updateProfitTargetPauses();
  }
  snapshot() {
    const s=super.snapshot();
    for(const side of SIDES) {
      const b=s.boxes[side];delete b.baseOrderValue;delete b.orderValue;delete b.totalMakerRebateEstimate;
      b.baseShares=BASE_SHARES;b.extraOrderValue=this.boxState[side].extraOrderValue;
      b.profitTarget=PROFIT_TARGET;b.profitTargetReached=this.boxState[side].profitTargetReached;
      const ps=s.accounts['5m'].positions.filter(p=>p.boxSide===side);
      b.openPnl=ps.every(p=>p.mark?.value!=null)?ps.reduce((sum,p)=>sum+p.mark.value+(p.proceeds||0)-p.cost-p.entryFees,0):null;
    }
    delete s.makerRebate;delete s.model;delete s.validation;delete s.schedule;
    return {...s,strategy:STRATEGY,execution:{orderType:'TAKER_IOC',makerRebates:0,entryFees:
      [...this.accounts['5m'].positions,...this.accounts['5m'].history].reduce((sum,p)=>sum+p.entryFees,0),exitFees:0}};
  }
}
DualTakerBot.STRATEGY=STRATEGY;
module.exports={DualTakerBot,STRATEGY,takerPlan,feesFor};
