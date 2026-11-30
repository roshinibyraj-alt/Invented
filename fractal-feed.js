'use strict';
const ProbabilityFeed=require('./probability-feed');
const Selector=require('./fractal-selector');
class FractalFeed extends ProbabilityFeed{
  constructor(options={}){
    super(options);this.candles=[];this.klineStatus='WAITING';this.klineError=null;
    this.klineSocket=null;this.lastTick=null;this.nextCandles=0;
    this.chainlinkOpenedAt=null;this.chainlinkConnectionAt=null;this.chainlinkReceivedAt=null;
    this.chainlinkRetryAttempts=0;this.chainlinkNextRetryAt=null;
  }
  start(){super.start();this.connectKlines();}
  stop(){super.stop();clearTimeout(this.klineRetry);clearInterval(this.klineWatch);
    this.klineSocket?.close();this.klineSocket=null;this.chainlinkNextRetryAt=null;}
  // Recovery is measured against THIS connection, never an old price left by
  // a previous socket. A silent provider remains an explicit advisory, not an entry veto.
  connect(){
    if(this.closed)return;
    clearTimeout(this.reconnect);clearInterval(this.ping);
    const previous=this.socket;this.socket=null;try{previous?.close();}catch{}
    this.chainlinkConnectionAt=this.now();this.chainlinkOpenedAt=null;this.chainlinkReceivedAt=null;
    this.chainlinkNextRetryAt=null;this.socketStatus='CONNECTING';
    let ws;
    try{ws=this.socket=new this.WebSocket('wss://ws-live-data.polymarket.com');}
    catch(e){this.socketError=e.message;this.socketStatus='DISCONNECTED';this.retry();return;}
    this.ping=setInterval(()=>this.chainlinkHeartbeat(ws),5000);this.ping.unref?.();
    ws.addEventListener('open',()=>{
      if(this.closed||ws!==this.socket)return;
      this.socketStatus='CONNECTED';this.chainlinkOpenedAt=this.now();
      try{ws.send(JSON.stringify({action:'subscribe',subscriptions:[
        {topic:'crypto_prices_chainlink',type:'*',filters:JSON.stringify({symbol:'btc/usd'})}]}));}
      catch(e){this.disconnectChainlink(ws,e.message);}
    });
    ws.addEventListener('message',e=>{
      if(this.closed||ws!==this.socket)return;
      try{
        const before=this.chainlink.at(-1)?.at??-Infinity;
        this.ingest(JSON.parse(String(e.data)));
        const at=this.chainlink.at(-1)?.at;
        if(Number.isFinite(at)&&at>before&&at<=this.now()&&this.now()-at<=3000){
          this.chainlinkReceivedAt=this.now();this.chainlinkRetryAttempts=0;this.socketError=null;
        }
      }catch{} // Heartbeat/non-price frames are not fabricated into samples.
    });
    ws.addEventListener('error',()=>this.disconnectChainlink(ws,'Chainlink WebSocket connection error'));
    ws.addEventListener('close',()=>this.disconnectChainlink(ws,'Chainlink connection closed; retry scheduled.'));
  }
  chainlinkHeartbeat(ws){
    if(this.closed||ws!==this.socket)return;
    const now=this.now();
    if(this.chainlinkOpenedAt===null){
      if(now-this.chainlinkConnectionAt>=20000)this.disconnectChainlink(ws,'Chainlink connection handshake timed out.');
      return;
    }
    const limit=this.chainlinkReceivedAt===null?60000:20000;
    if(now-(this.chainlinkReceivedAt??this.chainlinkOpenedAt)>=limit){
      this.disconnectChainlink(ws,'Chainlink price stream is silent or stale; retrying with backoff.');return;
    }
    try{if(ws.readyState===1)ws.send('PING');}
    catch(e){this.disconnectChainlink(ws,e.message);}
  }
  disconnectChainlink(ws,reason){
    if(ws!==this.socket)return;
    this.socket=null;clearInterval(this.ping);this.socketStatus='DISCONNECTED';this.socketError=reason;
    try{ws.close();}catch{}
    this.retry();
  }
  retry(){
    if(this.closed)return;
    clearTimeout(this.reconnect);
    const delay=Math.min(30000,2000*2**Math.min(this.chainlinkRetryAttempts++,4));
    this.chainlinkNextRetryAt=this.now()+delay;
    this.reconnect=setTimeout(()=>this.connect(),delay);this.reconnect.unref?.();
  }
  merge(candle){
    if(!Selector.valid(candle)||candle.openTime>this.now())return false;
    const previous=this.candles.find(c=>c.openTime===candle.openTime);
    if(previous?.closed&&!candle.closed)return false;
    this.candles=[...new Map([...this.candles,candle].map(c=>[c.openTime,c])).values()]
      .sort((a,b)=>a.openTime-b.openTime).slice(-150);
    return true;
  }
  connectKlines(){
    if(this.closed)return;
    this.klineStatus='CONNECTING';
    let ws;try{ws=this.klineSocket=new this.WebSocket('wss://data-stream.binance.vision/ws/btcusdt@kline_1m');}
    catch(e){this.klineError=e.message;this.retryKlines();return;}
    ws.addEventListener('open',()=>{
      if(this.closed||ws!==this.klineSocket)return;
      this.klineStatus='CONNECTED';this.klineError=null;
      clearInterval(this.klineWatch);
      this.klineWatch=setInterval(()=>{if(this.now()-(this.lastTick?.at||0)>15000)ws.close();},10000);
      this.klineWatch.unref?.();
    });
    ws.addEventListener('message',e=>{
      if(this.closed||ws!==this.klineSocket)return;
      try{const p=JSON.parse(String(e.data)),k=p.k,at=Number(p.E);
        if(p.s!=='BTCUSDT'||k?.i!=='1m'||!Number.isFinite(at)||at>this.now()||this.now()-at>5000)return;
        const candle={openTime:+k.t,closeTime:+k.T,open:+k.o,high:+k.h,low:+k.l,close:+k.c,volume:+k.v,closed:k.x===true};
        if(!this.merge(candle))return;
        if(!this.lastTick||at>=this.lastTick.at)this.lastTick={at,price:candle.close,source:'BINANCE_BTCUSDT_KLINE_WS'};
        this.klineError=null;
      }catch(e){this.klineError=e.message;}
    });
    ws.addEventListener('error',()=>{this.klineError='Binance one-minute WebSocket error';});
    ws.addEventListener('close',()=>{if(ws!==this.klineSocket)return;
      this.klineStatus='DISCONNECTED';clearInterval(this.klineWatch);this.retryKlines();});
  }
  retryKlines(){if(this.closed)return;clearTimeout(this.klineRetry);
    this.klineRetry=setTimeout(()=>this.connectKlines(),2000);this.klineRetry.unref?.();}
  async refreshHistory(){
    const now=this.now();if(now<this.nextCandles)return;this.nextCandles=now+10000;
    try{const rows=await this.json('https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=120');
      if(!Array.isArray(rows))throw Error('Invalid one-minute candle response');
      for(const r of rows)this.merge({openTime:+r[0],closeTime:+r[6],open:+r[1],high:+r[2],low:+r[3],
        close:+r[4],volume:+r[5],closed:+r[6]<this.now()});
      this.historyError=null;
    }catch(e){this.historyError=e.message;}
  }
  alignment(market,side,buffer){
    const now=this.now(),reference=this.reference;
    if(reference?.start!==market.start)return {ready:false,reason:this.referenceError||'Waiting for official opening reference.'};
    if(this.klineStatus!=='CONNECTED'||!this.lastTick||now-this.lastTick.at>5000||this.lastTick.at>now)
      return {ready:false,reason:'Live BTC one-minute WebSocket price is stale.'};
    const points=this.chainlink.filter(p=>p.at<=now).sort((a,b)=>a.at-b.at);
    const end=Math.floor(now/1000)*1000,samples=[];let index=0;
    for(let t=end-59000;t<=end;t+=1000){
      while(index+1<points.length&&points[index+1].at<=t)index++;
      const p=points[index];
      if(!p||p.at>t||t-p.at>3000)return {ready:false,reason:'Waiting for a gap-free 60-second Chainlink sample history.'};
      samples.push(p.price);
    }
    if(now-(points.at(-1)?.at||0)>3000)return {ready:false,reason:'Chainlink samples are stale.'};
    const estimatedTwap=samples.reduce((a,b)=>a+b,0)/60;
    const gap=estimatedTwap-reference.price;
    return {ready:true,aligned:side==='UP'?gap>=buffer:gap<=-buffer,
      reference:reference.price,estimatedTwap,gap,
      source:'DERIVED_60S_CHAINLINK_ESTIMATE',officialCurrentTwap:false,
      reason:'Alignment uses a derived trailing 60-second Chainlink estimate, not a verified official current TWAP or a win probability.'};
  }
  snapshot(){
    const latest=this.chainlink.at(-1)||null,age=latest?this.now()-latest.at:null;
    return {interval:'1m',source:'Binance BTCUSDT',status:this.klineStatus,error:this.klineError,
      historyError:this.historyError,lastTick:this.lastTick,candles:this.candles.slice(-120),
      fractals:Selector.fractals(this.candles,this.now()),reference:this.reference,referenceError:this.referenceError,
      chainlink:{status:this.socketStatus,latest,error:this.socketError,dataStatus:age!==null&&age>=0&&age<=3000?'LIVE':'STALE',
        ageMs:age,informational:true,blocksEntries:false,retryAttempts:this.chainlinkRetryAttempts,
        nextRetryAt:this.chainlinkNextRetryAt,bootstrapGraceMs:60000}};
  }
}
module.exports=FractalFeed;
