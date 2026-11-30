'use strict';
const {CalibratedBot}=require('./calibrated-bot');
const {DualBoxBot}=require('./dual-box-bot');
const {ProbabilityBot}=require('./probability-bot');
const Feed=require('./fractal-feed');
const Selector=require('./fractal-selector');
const EPS=1e-6,LEGACY_ID='invented-btc5m-dual-box-taker-adaptive-v10';
const STRATEGY=Object.freeze({id:'invented-btc5m-fractal1m-v11',version:11,
  name:'BTC 5m · Confirmed 1m Williams fractals',mode:'PAPER',
  ...Selector.CONFIG,submissionLatencyMs:500,orderType:'TAKER_IOC',maxAllInPrice:null,maxSpread:null,
  entryGateRevision:'unrestricted-valid-asks-v2',referenceAlignmentRequired:false,
  takeProfitBid:.99,takeProfitAccountingPrice:1,stopLossBid:.01,
  setups:['BREAKOUT','RETEST','FAILED_BREAKOUT'],
  selection:'EMA9/21 separation above 0.15 ATR selects trend breakout/retest; otherwise range failed-breakout. Strict five-bar fractals require two CLOSED right-hand candles. Conflicts or stale data skip.',
  costGuard:'No maximum ask-price or spread gate. Submit for up to 50 shares against the actual fresh matching-token asks; actual cash and visible depth limit paper fills. Entry fees remain charged. This is NOT a calibrated positive-edge estimate.',
  exits:'Existing rules retained: bid >= .99 credits a synthetic $1/share; bid <= .01 sells actual visible bid depth, with no additional exit fee. Remaining shares await official resolution.',
  removed:'No dual-side opening orders, $300 box pauses, ten-window sizing reviews or recovery scaling.',
  warning:'Unproven paper-only rules. Chart: Binance BTCUSDT. Chainlink alignment is informational only and cannot veto entries. No calibrated win probability. Synthetic TP is not an executable $1 sale.'});
function knownFees(m){
  const f=m.feesEnabled===false?{rate:0,exponent:1}:m.feeSchedule;
  return f&&Number.isFinite(f.rate)&&f.rate>=0&&f.rate<=1
    &&Number.isFinite(f.exponent)&&f.exponent>=0?f:null;
}
function planProblem(q,cash,m){
  const f=knownFees(m);
  if(!f)return ['UNKNOWN_FEES','Official entry fee schedule is unavailable.'];
  const unit=q.bestAsk+f.rate*(q.bestAsk*(1-q.bestAsk))**f.exponent;
  if(cash<unit-EPS)return ['INSUFFICIENT_CASH','Available cash cannot cover even one share at the best ask including fees.'];
  return ['INSUFFICIENT_DEPTH','No executable ask shares are available within the paper account cash.'];
}
function plan(q,cash,m){
  const f=knownFees(m);
  if(!f||!Number.isFinite(q?.bestAsk)||!Number.isFinite(q?.bestBid))return null;
  let shares=0,cost=0,fees=0;const fills=[];
  for(const l of q.asks){
    const feeUnit=f.rate*(l.price*(1-l.price))**f.exponent;
    const n=Math.floor(Math.min(50-shares,l.size,Math.max(0,cash-cost-fees-.00001)/(l.price+feeUnit))*1e6)/1e6;
    if(n<=EPS)continue;
    const fee=Number((n*feeUnit).toFixed(5));
    shares+=n;cost+=n*l.price;fees+=fee;fills.push({price:l.price,shares:n,fee});
    if(shares>=50-EPS)break;
  }
  return shares>EPS&&cost+fees<=cash+EPS?{shares,cost,fees,fills,entryPrice:cost/shares,
    entryFeeRate:f.rate,entryFeeExponent:f.exponent}:null;
}
class FractalBot extends CalibratedBot{
  constructor(options={}){
    super(options);this.feed=options.feed||new Feed({now:this.now});
    this.entryLocks={};this.entryOrders=[];this.signalLog=[];this.tradeSequence=0;
    this.strategyMigration=null;this.ledgerReset=null;this.historyResetRequestId=null;
    this.marketStream=null;this.marketStreamKey=null;this.marketStreamStatus='WAITING';this.marketStreamError=null;
    this.prefetchedMarkets=new Map();this.prefetchPromises=new Map();
    this.lastTopOfBook=null;
    this.entryDiagnostics={revision:STRATEGY.entryGateRevision,since:this.now(),counts:{},recent:[],lastBlock:null,priorRevisions:[]};
    this.diagnosticKeys=new Set();
  }
  start(){this.feed.start();super.start();}
  stop(){super.stop();this.feed.stop();this.marketStream?.close?.();this.marketStream=null;}
  async refresh(tf,now){
    await this.feed.refreshHistory();
    await DualBoxBot.prototype.refresh.call(this,tf,now);
    const m=this.records[tf].market;
    if(m){await this.feed.refreshReference(m);this.consider(tf,this.now());}
  }
  handleMakerTrade(){} // No legacy maker fills or box orders can execute.
  updateQueueFromBook(){}
  decide(r,action,reason,extra={}){
    r.status=reason;r.decision={at:this.now(),action,reason,...extra};
  }
  referenceInfo(m,side,buffer){
    try{return {...this.feed.alignment(m,side,buffer),informational:true,blocksEntries:false};}
    catch(e){return {ready:false,reason:'Informational Chainlink check unavailable: '+e.message,
      informational:true,blocksEntries:false};}
  }
  block(r,code,reason,signal=null){
    this.decide(r,'SKIP',reason,{code});
    const row={at:this.now(),code,reason,windowStart:r.market?.start,
      signalId:signal?.id||null,side:signal?.side||null,setup:signal?.setup||null};
    this.entryDiagnostics.lastBlock=row;
    if(!signal?.id)return;
    const key=signal.id+':'+code;
    if(this.diagnosticKeys.has(key))return;
    this.diagnosticKeys.add(key);
    if(this.diagnosticKeys.size>2000)this.diagnosticKeys.delete(this.diagnosticKeys.values().next().value);
    this.entryDiagnostics.counts[code]=(this.entryDiagnostics.counts[code]||0)+1;
    this.entryDiagnostics.recent.unshift(row);this.entryDiagnostics.recent=this.entryDiagnostics.recent.slice(0,100);
    this.dirty=true;
  }
  consider(tf,now){
    const r=this.records[tf],m=r.market,a=this.accounts[tf];
    if(!m||now<m.start||now>=m.end||m.raw?.closed||m.raw?.acceptingOrders===false){
      r.pending=null;this.block(r,'MARKET_NOT_OPEN','Waiting for an open current BTC five-minute market.');return;
    }
    if(this.manageExits(r,a,now))return;
    if(a.positions.some(p=>p.windowStart===m.start)){
      r.pending=null;this.decide(r,'HOLD','Position already held in this window; no second entry.');return;
    }
    const elapsed=(now-m.start)/1000;
    if(elapsed<30||elapsed>195){
      if(r.pending)this.cancelPending(r,'Entry time limit passed.');
      this.block(r,elapsed<30?'EARLY_WINDOW':'LATE_WINDOW',elapsed<30?'First 30 seconds: waiting.':'After 195 seconds: no new entries.');return;
    }
    const signal=Selector.evaluate(this.feed.candles,now);r.fractalSignal=signal;
    if(signal.action!=='SKIP'&&!this.signalLog.some(s=>s.id===signal.id)){
      this.signalLog.unshift(signal);this.signalLog=this.signalLog.slice(0,300);this.dirty=true;
    }
    if(signal.action==='SKIP'||signal.at<m.start){
      if(r.pending)this.cancelPending(r,'Closed-candle signal expired or changed.');
      this.block(r,signal.at<m.start?'OLD_SIGNAL':'NO_SIGNAL',
        signal.at<m.start?'Signal predates this window; waiting for a new closed candle.':signal.reason,signal);return;
    }
    const side=signal.side;r.alignment=this.referenceInfo(m,side,signal.buffer);
    const tick=this.feed.lastTick;
    const freshSpot=this.feed.klineStatus==='CONNECTED'&&tick&&Number.isFinite(tick.price)
      &&Number.isFinite(tick.at)&&tick.at<=now&&now-tick.at<=5000;
    const holds=freshSpot&&(tick.price-signal.level.price)*(side==='UP'?1:-1)>signal.buffer;
    if(!holds){
      if(r.pending)this.cancelPending(r,'Live BTC price became stale or stopped holding the fractal level.');
      this.block(r,freshSpot?'LEVEL_NOT_HELD':'STALE_SPOT',
        freshSpot?'Live BTC price no longer holds the fractal level.':'Live BTC WebSocket price is stale or disconnected.',signal);return;
    }
    const lock=this.entryLocks[String(m.start)];
    if(lock&&(!r.pending||lock.status!=='PENDING')){
      this.block(r,'WINDOW_USED','One entry request already used this window, including cancelled or partial IOC orders.',signal);return;
    }
    if(r.pending&&(r.pending.signalId!==signal.id||r.pending.side!==side)){
      this.cancelPending(r,'Fractal signal changed during execution latency.');
      this.block(r,'SIGNAL_CHANGED','Fractal signal changed during execution latency.',signal);return;
    }
    const q=r.quotes[side];
    const fresh=this.fresh(q,m,side,now);
    if(!fresh||!plan(q,a.cash,m)){
      if(r.pending&&((fresh&&now>=r.pending.dueAt&&q.updatedAt>=r.pending.dueAt&&q.exchangeAt>=r.pending.dueAt)
        ||now-r.pending.at>5000))
        this.cancelPending(r,'First post-latency executable book violated cost, cash or depth limits; no retry.');
      const [code,reason]=fresh?planProblem(q,a.cash,m):['STALE_BOOK','Waiting for a fresh, matching-token order book.'];
      this.block(r,code,reason,signal);return;
    }
    if(!r.pending){
      r.pending={at:now,dueAt:now+500,side,signalId:signal.id,windowStart:m.start,signal};
      this.entryLocks[String(m.start)]={status:'PENDING',at:now,signalId:signal.id};
      this.dirty=true;this.decide(r,'PENDING',`${side} ${signal.setup}: waiting 500 ms and a later executable book.`);return;
    }
    const pending=r.pending;
    if(now<pending.dueAt||q.updatedAt<pending.dueAt||q.exchangeAt<pending.dueAt){
      if(now-pending.at>5000){
        this.cancelPending(r,'No post-latency exchange book; request cancelled.');
        this.block(r,'NO_POST_LATENCY_BOOK','No post-latency exchange book; request cancelled.',signal);
      }else this.decide(r,'PENDING','Waiting for a fresh exchange book after the 500 ms deadline.',{code:'POST_LATENCY_BOOK',side});
      return;
    }
    const fill=plan(q,a.cash,m);
    const p={id:`fractal-${m.start}-${++this.tradeSequence}`,strategyId:STRATEGY.id,timeframe:'5m',
      marketId:m.id,marketSlug:m.slug,title:m.title,tokenId:m.tokens[side],side,
      windowStart:m.start,windowEnd:m.end,...fill,initialShares:fill.shares,initialCost:fill.cost,
      entryFees:fill.fees,exitFees:0,feeRate:0,feeExponent:1,proceeds:0,payout:0,sales:[],
      status:'OPEN',openedAt:now,spotAtEntry:tick.price,entryReason:signal.reason,fractalSignal:signal,
      fillModel:'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH',mark:null};
    a.cash-=fill.cost+fill.fees;a.positions.unshift(p);p.mark=this.mark(p,q,now);
    const order={id:p.id,windowStart:m.start,side,requestedAt:pending.at,executedAt:now,
      requestedShares:50,filledShares:fill.shares,cancelledShares:50-fill.shares,
      averagePrice:fill.entryPrice,fees:fill.fees,status:fill.shares>=50-EPS?'FILLED':'IOC_PARTIAL',
      signalId:signal.id,spotAtEntry:tick.price,actualLatencyMs:now-pending.at};
    this.entryOrders.unshift(order);this.entryOrders=this.entryOrders.slice(0,500);
    this.entryLocks[String(m.start)]={status:'FILLED',positionId:p.id,at:now};
    r.pending=null;this.dirty=true;this.decide(r,'BOUGHT',`${side}: ${fill.shares.toFixed(2)} shares via ${signal.setup}.`,{side});
    this.log(`Fractal ${signal.setup} ${side}: ${fill.shares.toFixed(2)} shares at ${fill.entryPrice.toFixed(4)}; entry fee ${fill.fees.toFixed(5)}.`);
  }
  cancelPending(r,reason){
    const p=r.pending;if(!p)return;
    this.entryLocks[String(p.windowStart)]={status:'CANCELLED',at:this.now(),reason};
    this.entryOrders.unshift({windowStart:p.windowStart,side:p.side,requestedAt:p.at,
      status:'CANCELLED',filledShares:0,requestedShares:50,reason,signalId:p.signalId});
    this.entryOrders=this.entryOrders.slice(0,500);r.pending=null;this.dirty=true;
  }
  resetPaperHistory(saved,archive,requestId){
    const now=this.now(),start=Math.floor(now/300000)*300000;
    const fs=require('node:fs'),path=require('node:path'),a=saved.accounts?.['5m'];
    const bytes=fs.statSync(archive).size;
    this.accounts={'5m':{initialCapital:1500,cash:1500,positions:[],history:[],equityCurve:[]}};
    this.events=[];this.entryOrders=[];this.signalLog=[];this.tradeSequence=0;
    this.entryDiagnostics={revision:STRATEGY.entryGateRevision,since:now,counts:{},recent:[],lastBlock:null,priorRevisions:[]};this.diagnosticKeys=new Set();
    this.strategyMigration=null;this.historyResetRequestId=requestId;
    this.entryLocks={[String(start)]:{status:'RESET_GUARD',
      reason:'Requested reset blocks another entry in the same window; start fresh next window.'}};
    this.records['5m'].pending=null;this.records['5m'].exitDepths={};
    this.ledgerReset={requestId,at:now,fromStrategyId:saved.strategyId,toStrategyId:STRATEGY.id,
      initialCapital:1500,archiveFile:path.basename(archive),archiveBytes:bytes,
      archivedClosed:a?.history?.length||0,archivedOpen:a?.positions?.length||0,
      previousCash:a?.cash??null,blockedWindowStart:start,
      reason:'User requested a one-time fresh paper balance, trade history and positions for the fractal bot.'};
    this.log('Archived the full prior ledger and reset this bot to $1,500 with no paper positions or trade history.');
    this.dirty=true;
  }
  restoreLedger(saved){
    if(![STRATEGY.id,LEGACY_ID].includes(saved.strategyId))throw Error('Unsupported fractal ledger; refusing a reset.');
    const a=saved.accounts?.['5m'];
    if(!a||a.initialCapital!==1500||!Number.isFinite(a.cash)||a.cash<-.000001
      ||!Array.isArray(a.positions)||!Array.isArray(a.history)||!Array.isArray(a.equityCurve))
      throw Error('Invalid fractal paper account.');
    let cash=a.initialCapital;const ids=new Set();
    for(const p of [...a.positions,...a.history]){
      if(!p?.id||ids.has(p.id)||!['UP','DOWN'].includes(p.side)||!(p.initialShares>0)
        ||![p.cost,p.entryFees,p.proceeds,p.exitFees,p.fees].every(Number.isFinite)
        ||[p.cost,p.entryFees,p.proceeds,p.exitFees].some(x=>x<0)
        ||(!a.positions.includes(p)&&!Number.isFinite(p.payout)))
        throw Error('Invalid or duplicate preserved position.');
      ids.add(p.id);cash-=p.cost+p.entryFees;
      cash+=(a.positions.includes(p)?p.proceeds:p.payout)+(p.makerRebateAccrued||0);
    }
    if(Math.abs(cash-a.cash)>.0001)throw Error('Preserved paper ledger failed cash reconciliation.');
    this.accounts=structuredClone(saved.accounts);this.events=structuredClone(saved.events||[]);
    this.tradeSequence=saved.tradeSequence||0;this.ledgerReset=saved.ledgerReset||null;
    this.historyResetRequestId=saved.historyResetRequestId||null;
    this.entryLocks=structuredClone(saved.entryLocks||{});
    this.entryOrders=structuredClone(saved.entryOrders||[]);
    this.signalLog=structuredClone(saved.signalLog||[]);
    const oldDiagnostics=saved.entryDiagnostics||{};
    const previous=structuredClone(oldDiagnostics.priorRevisions||[]);
    if(oldDiagnostics.revision&&oldDiagnostics.revision!==STRATEGY.entryGateRevision)
      previous.unshift({revision:oldDiagnostics.revision,since:oldDiagnostics.since,
        counts:oldDiagnostics.counts||{},recent:oldDiagnostics.recent||[]});
    this.entryDiagnostics=oldDiagnostics.revision===STRATEGY.entryGateRevision
      ?structuredClone(oldDiagnostics)
      :{revision:STRATEGY.entryGateRevision,since:this.now(),counts:{},recent:[],lastBlock:null,priorRevisions:previous.slice(0,5)};
    this.entryDiagnostics.priorRevisions=previous.slice(0,5);
    this.diagnosticKeys=new Set(saved.diagnosticKeys||[]);
    this.records['5m'].exitDepths=structuredClone(saved.exitDepths||{});
    for(const p of [...a.positions,...a.history])this.entryLocks[String(p.windowStart)]||={status:'FILLED',positionId:p.id};
    for(const [key,lock] of Object.entries(this.entryLocks))if(lock.status==='PENDING')
      this.entryLocks[key]={...lock,status:'CANCELLED',reason:'Restart cancelled an unfilled request; no duplicate entry.'};
    if(saved.strategyId===LEGACY_ID){
      const start=Math.floor(this.now()/300000)*300000;
      this.entryLocks[String(start)]||={status:'MIGRATION_GUARD',reason:'Legacy window blocked during strategy replacement.'};
      this.strategyMigration={at:this.now(),fromStrategyId:LEGACY_ID,toStrategyId:STRATEGY.id,
        preservedCash:a.cash,preservedClosed:a.history.length,preservedOpen:a.positions.length};
      this.log('Replaced dual-box entries with confirmed one-minute fractals; all paper history and positions preserved.');
    }else this.strategyMigration=saved.strategyMigration||null;
    this.dirty=true;
  }
  async flushLedger(){
    if(!this.ledgerStore)return;
    const payload=structuredClone({strategyId:STRATEGY.id,accounts:this.accounts,events:this.events,
      tradeSequence:this.tradeSequence,ledgerReset:this.ledgerReset,strategyMigration:this.strategyMigration,
      historyResetRequestId:this.historyResetRequestId,
      entryLocks:this.entryLocks,entryOrders:this.entryOrders,signalLog:this.signalLog,
      entryDiagnostics:this.entryDiagnostics,diagnosticKeys:[...this.diagnosticKeys],
      exitDepths:this.records['5m'].exitDepths||{},savedAt:this.now()});
    this.saveChain=this.saveChain.catch(()=>{}).then(()=>this.ledgerStore.save(payload));
    try{await this.saveChain;this.lastSavedAt=this.now();this.persistenceError=null;}
    catch(e){this.persistenceError=e.message;throw e;}
  }
  snapshot(){
    const s=super.snapshot(),a=s.accounts['5m'];
    const currentRows=[...this.accounts['5m'].history,...this.accounts['5m'].positions]
      .filter(p=>p.strategyId===STRATEGY.id);
    return {...s,strategy:STRATEGY,chart:this.feed.snapshot(),signals:this.signalLog.slice(0,100),
      orders:this.entryOrders.slice(0,100),entryLocks:this.entryLocks,
      entryDiagnostics:{...this.entryDiagnostics,
      counting:'Each technical signal counted once per rejection reason; no retrospective reasons inferred.',
      priceAndSpreadGates:false},
      referenceAlignment:this.records['5m'].market
        ?this.referenceInfo(this.records['5m'].market,'UP',0):null,
      strategyMigration:this.strategyMigration,ledgerReset:this.ledgerReset,
      historyResetRequestId:this.historyResetRequestId,
      legacyHistoryPreserved:!!this.strategyMigration,newStrategy:{closed:currentRows.filter(p=>Number.isFinite(p.pnl)).length,
        realizedPnl:currentRows.reduce((sum,p)=>sum+(p.pnl||0),0)},
      marketStream:{status:this.marketStreamStatus,error:this.marketStreamError},
      account:a};
  }
}
// Reuse transport/book normalization and existing exit accounting only.
// No box placement, adaptation, pause or model entry methods are inherited.
for(const method of ['prefetchMarket','ensureMarketStream','handleMarketMessage','sideForToken',
  'applyBookMessage','applyPriceChangeMessage','applyBestBidAskMessage'])
  FractalBot.prototype[method]=DualBoxBot.prototype[method];
for(const method of ['fresh','exitBook','manageExits','closePaperPosition'])
  FractalBot.prototype[method]=ProbabilityBot.prototype[method];
FractalBot.STRATEGY=STRATEGY;
module.exports={FractalBot,STRATEGY,plan,LEGACY_ID};
