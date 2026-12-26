'use strict';
const data = require('./wick-market-data');
const STRATEGY = {
  id: 'invented-btc5m-ask94-flat300-stop90-v1',
  name: 'BTC 5m · 94¢ entry / 90¢ stop',
  mode: 'PAPER', timeframes: ['5m'], targetShares: 300,
  entryAsk: .94, stopBid: .90, takeProfit: 1, latencyMs: 500,
  exit: 'One 300-share entry per window. Best-bid stop at $0.90; otherwise official $1/$0 settlement.',
  warning: 'Paper simulation. Taker fills use visible depth, latency and fees; trigger prices are not guaranteed fills.',
};
const SIDES = ['UP', 'DOWN'];
function levels(rows, descending = false) {
  return (rows || []).map(r => ({ price: Number(r.price), size: Number(r.size) }))
    .filter(r => Number.isFinite(r.price) && r.price > 0 && r.price < 1 && Number.isFinite(r.size) && r.size > 0)
    .sort((a, b) => descending ? b.price-a.price : a.price-b.price);
}
function quote(book, market, side, at) {
  if (String(book.asset_id) !== String(market.tokens[side])) throw new Error('CLOB book token mismatch');
  const timestamp = Number(book.timestamp);
  if (!Number.isFinite(timestamp) || timestamp > at + 1000 || at - timestamp > 10000) {
    throw new Error('Stale or missing exchange book timestamp');
  }
  const bids = levels(book.bids, true), asks = levels(book.asks);
  if (bids.length && asks.length && bids[0].price > asks[0].price) throw new Error('Crossed CLOB book');
  return { bids, asks, bestBid: bids[0]?.price ?? null, bestAsk: asks[0]?.price ?? null,
    updatedAt: at, exchangeAt: timestamp, tokenId: market.tokens[side] };
}

function timestampMilliseconds(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

function buyPlan(q, cash, feeRate, exponent = 1) {
  if (!q || q.bestAsk == null || q.bestAsk < STRATEGY.entryAsk
    || !Number.isFinite(feeRate) || feeRate < 0 || feeRate > 1
    || !Number.isFinite(exponent) || exponent < 0 || q.bestAsk == null) return null;
  const budget = cash;
  let shares = 0, cost = 0, fees = 0;
  const fills = [];
  for (const l of q.asks) {
    const unitFee = feeRate * Math.pow(l.price * (1-l.price), exponent);
    // Reserve per-level fee rounding as well as the displayed 2% cash budget.
    const n = Math.min(STRATEGY.targetShares-shares, l.size,
      Math.max(0, budget-cost-fees-.00001)/(l.price+unitFee));
    if (n < .00001) break;
    const fee = Number((n * unitFee).toFixed(5));
    fills.push({ price: l.price, shares: n, fee });
    shares += n; cost += n*l.price; fees += fee;
    if (shares >= STRATEGY.targetShares-.000001) break;
  }
  // Flat means exactly 300, not a silently reduced cash/depth-based size.
  if (shares < STRATEGY.targetShares-.000001 || cost+fees > budget+.000001) return null;
  return { shares, cost, fees, fills, entryPrice: cost/shares,
    budget };
}

class CalibratedBot {
  constructor({
    marketData = data,
    worker,
    ledgerStore = null,
    now = Date.now,
    timeframes = STRATEGY.timeframes,
  } = {}) {
    this.data = marketData; this.worker = worker; this.ledgerStore = ledgerStore; this.now = now;
    this.timeframes = [...timeframes];
    this.status = 'STARTING'; this.running = false; this.busy = false; this.saveChain = Promise.resolve();
    this.events = []; this.lastError = null; this.lastSavedAt = null; this.persistenceError = null; this.dirty = false;
    this.accounts = Object.fromEntries(this.timeframes.map(tf => [tf, {
      initialCapital: 1500, cash: 1500, positions: [], history: [], equityCurve: [],
    }]));
    this.records = Object.fromEntries(this.timeframes.map(tf => [tf, {
      timeframe: tf, market: null, quotes: {}, nextLookup: 0, status: 'Discovering current market', pending: null,
    }]));
    this.lastSettlement = 0; this.lastSample = 0;
    this.useClobQuoteStream = false;
    this.clobQuoteStream = null;
    this.clobQuoteStreamKey = null;
    this.clobQuoteStreamGeneration = 0;
    this.clobOrderBooks = { UP: null, DOWN: null };
    this.clobLivePriceHints = { UP: null, DOWN: null };
    this.clobQuoteWebSocket = {
      status: 'WAITING',
      connectedAt: null,
      lastMessageAt: null,
      lastBookAt: null,
      reconnectCount: 0,
      error: null,
    };
  }
  log(message) {
    this.events.unshift({ at: this.now(), message });
    this.events = this.events.slice(0, 100);
    console.log('[paper]', message);
  }
  restoreLedger(saved) {
    if (saved.strategyId !== STRATEGY.id || !saved.accounts) throw new Error('Wrong paper strategy ledger');
    for (const tf of this.timeframes) {
      const a = saved.accounts[tf];
      if (!a || !Number.isFinite(a.cash) || !Array.isArray(a.positions) || !Array.isArray(a.history)) {
        throw new Error(`Invalid ${tf} saved account`);
      }
    }
    this.accounts = saved.accounts;
    this.events = saved.events || [];
  }
  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({ strategyId: STRATEGY.id, accounts: this.accounts,
      events: this.events, savedAt: this.now() }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try { await write; this.lastSavedAt = this.now(); this.persistenceError = null; }
    catch (e) { this.persistenceError = e.message; throw e; }
  }
  start() {
    this.running = true;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 2000);
  }
  stop() {
    this.running = false;
    clearInterval(this.timer);
    this.closeClobQuoteStream();
  }
  async refresh(tf, now) {
    const record = this.records[tf], duration = parseInt(tf)*60000;
    const start = Math.floor(now/duration)*duration;
    if (record.targetStart !== start) {
      this.closeClobQuoteStream();
      record.targetStart = start; record.market = null; record.quotes = {};
      this.clobOrderBooks = { UP: null, DOWN: null };
      this.clobLivePriceHints = { UP: null, DOWN: null };
      record.pending = null; record.nextLookup = 0; record.status = 'Discovering current market';
    }
    if (!record.market && now >= record.nextLookup) {
      record.nextLookup = now + 15000;
      record.market = await this.data.getBtcMarket(start, duration);
      if (record.market && (record.market.start !== start || record.market.end !== start+duration)) {
        record.market = null; throw new Error('Market discovery returned wrong window');
      }
    }
    if (!record.market) return;
    const market = record.market;
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      this.closeClobQuoteStream();
      record.status = 'Market not accepting orders'; record.pending = null; return;
    }
    if (this.useClobQuoteStream) {
      this.ensureClobQuoteStream(market);
    } else {
      await Promise.all(SIDES.map(async side => {
        try {
          const book = await this.data.getBook(market.tokens[side]);
          // A response arriving after rollover must never attach to the next window.
          if (this.now() >= market.end || this.now() < market.start) return;
          record.quotes[side] = quote(book, market, side, this.now());
        } catch (e) { delete record.quotes[side]; record.status = e.message; }
      }));
    }
    const a = this.accounts[tf];
    for (const position of a.positions) {
      if (position.marketId !== market.id) continue;
      position.mark = this.mark(position, record.quotes[position.side], now);
    }
    this.consider(tf, this.now());
  }
  ensureClobQuoteStream(market) {
    const streamKey = `${market.id || market.slug || market.start}:${market.tokens.UP}:${market.tokens.DOWN}`;
    if (this.clobQuoteStreamKey === streamKey) return;
    this.closeClobQuoteStream();
    this.clobQuoteStreamKey = streamKey;
    this.clobOrderBooks = { UP: null, DOWN: null };
    this.clobLivePriceHints = { UP: null, DOWN: null };
    const generation = this.clobQuoteStreamGeneration;
    if (typeof this.data.connectMarketStream !== 'function') {
      this.clobQuoteStreamKey = null;
      this.clobQuoteWebSocket = {
        ...this.clobQuoteWebSocket,
        status: 'ERROR',
        connectedAt: null,
        lastMessageAt: null,
        lastBookAt: null,
        error: 'Polymarket CLOB WebSocket is unavailable.',
      };
      return;
    }
    this.clobQuoteWebSocket = {
      ...this.clobQuoteWebSocket,
      status: 'CONNECTING',
      connectedAt: null,
      lastMessageAt: null,
      lastBookAt: null,
      error: null,
    };
    try {
      this.clobQuoteStream = this.data.connectMarketStream(
        [market.tokens.UP, market.tokens.DOWN],
        {
          heartbeatMs: 10_000,
          reconnectMinMs: 1_000,
          reconnectMaxMs: 15_000,
          onStatus: update => {
            if (generation !== this.clobQuoteStreamGeneration) return;
            this.clobQuoteWebSocket = { ...this.clobQuoteWebSocket, ...update };
            if (update.status === 'CONNECTED') this.clobQuoteWebSocket.connectedAt = this.now();
          },
          onMessage: message => {
            if (generation !== this.clobQuoteStreamGeneration) return;
            this.handleClobQuoteMessage(message, market);
          },
        },
      );
    } catch (error) {
      this.clobQuoteStreamKey = null;
      this.clobQuoteWebSocket = {
        ...this.clobQuoteWebSocket,
        status: 'ERROR',
        error: String(error?.message || error).slice(0, 180),
      };
    }
  }
  closeClobQuoteStream() {
    this.clobQuoteStreamGeneration += 1;
    this.clobQuoteStream?.close?.();
    this.clobQuoteStream = null;
    this.clobQuoteStreamKey = null;
    this.clobQuoteWebSocket.status = 'DISCONNECTED';
  }
  clobSideForToken(tokenId, market) {
    const token = String(tokenId || '');
    return SIDES.find(side => String(market?.tokens?.[side]) === token) || null;
  }
  handleClobQuoteMessage(
    message,
    market = Object.values(this.records).find(record => record.market)?.market,
  ) {
    if (Array.isArray(message)) {
      for (const item of message) this.handleClobQuoteMessage(item, market);
      return;
    }
    if (!message || typeof message !== 'object' || !market) return;
    const type = String(message.event_type || message.eventType || '');
    if (!type) return;
    const now = this.now();
    let changed = false;
    if (type === 'book') changed = this.applyClobBookSnapshot(message, market, now);
    else if (type === 'price_change' || type === 'price_changes') {
      changed = this.applyClobPriceChanges(message, market, now);
    } else if (type === 'best_bid_ask') {
      changed = this.applyClobBestBidAsk(message, market, now);
    }
    if (!changed) return;
    this.clobQuoteWebSocket.lastMessageAt = now;
    this.clobQuoteWebSocket.error = null;
    if (type === 'book' || type === 'price_change' || type === 'price_changes') {
      this.clobQuoteWebSocket.lastBookAt = now;
      const match = Object.entries(this.records)
        .find(([, candidate]) => candidate.market?.id === market.id);
      if (!match) return;
      const [timeframe, record] = match;
      for (const position of this.accounts[timeframe]?.positions || []) {
        if (position.marketId === market.id && record.quotes[position.side]) {
          position.mark = this.mark(position, record.quotes[position.side], now);
        }
      }
      if (this.running && record.market?.id === market.id) this.consider(timeframe, now);
    }
  }
  updateClobQuoteFromBook(side, market, book, now) {
    try {
      const next = quote(book, market, side, now);
      const previous = this.clobOrderBooks[side];
      if (previous && next.exchangeAt < previous.timestamp) return false;
      this.clobOrderBooks[side] = {
        asset_id: market.tokens[side],
        timestamp: next.exchangeAt,
        bids: next.bids.map(level => ({ price: String(level.price), size: String(level.size) })),
        asks: next.asks.map(level => ({ price: String(level.price), size: String(level.size) })),
      };
      const record = Object.values(this.records)
        .find(candidate => candidate.market?.id === market.id);
      if (!record) return false;
      record.quotes[side] = next;
      this.clobLivePriceHints[side] = {
        bestBid: next.bestBid,
        bestAsk: next.bestAsk,
        updatedAt: next.updatedAt,
        exchangeAt: next.exchangeAt,
      };
      return true;
    } catch (error) {
      this.clobQuoteWebSocket.error = String(error?.message || error).slice(0, 180);
      return false;
    }
  }
  applyClobBookSnapshot(message, market, now) {
    const tokenId = message.asset_id || message.assetId;
    const side = this.clobSideForToken(tokenId, market);
    const timestamp = timestampMilliseconds(message.timestamp);
    if (!side || timestamp == null) return false;
    return this.updateClobQuoteFromBook(side, market, {
      asset_id: String(tokenId),
      timestamp,
      bids: Array.isArray(message.bids) ? message.bids : [],
      asks: Array.isArray(message.asks) ? message.asks : [],
    }, now);
  }
  applyClobPriceChanges(message, market, now) {
    const changes = Array.isArray(message.price_changes)
      ? message.price_changes
      : Array.isArray(message.priceChanges) ? message.priceChanges : [];
    const timestamp = timestampMilliseconds(message.timestamp);
    if (!changes.length || timestamp == null) return false;
    const changedSides = new Set();
    for (const change of changes) {
      const side = this.clobSideForToken(change.asset_id || change.assetId, market);
      const book = side && this.clobOrderBooks[side];
      if (!book || timestamp < book.timestamp) continue;
      const price = Number(change.price);
      const size = Number(change.size);
      if (!(price > 0 && price < 1) || !Number.isFinite(size)) continue;
      const direction = String(change.side || '').toUpperCase();
      const isAsk = ['SELL', 'ASK', 'ASKS'].includes(direction);
      const isBid = ['BUY', 'BID', 'BIDS'].includes(direction);
      const levels = isAsk ? book.asks : isBid ? book.bids : null;
      if (!levels) continue;
      const index = levels.findIndex(level => Math.abs(Number(level.price) - price) < 1e-7);
      if (size <= 0) {
        if (index >= 0) levels.splice(index, 1);
      } else if (index >= 0) {
        levels[index].size = String(size);
      } else {
        levels.push({ price: String(price), size: String(size) });
      }
      levels.sort((a, b) => isBid
        ? Number(b.price) - Number(a.price) : Number(a.price) - Number(b.price));
      book.timestamp = timestamp;
      changedSides.add(side);
    }
    let changed = false;
    for (const side of changedSides) {
      changed = this.updateClobQuoteFromBook(side, market, this.clobOrderBooks[side], now) || changed;
    }
    return changed;
  }
  applyClobBestBidAsk(message, market, now) {
    const side = this.clobSideForToken(message.asset_id || message.assetId, market);
    const timestamp = timestampMilliseconds(message.timestamp);
    if (!side || timestamp == null) return false;
    const previous = this.clobLivePriceHints[side];
    if (previous && timestamp < previous.exchangeAt) return false;
    const readPrice = value => {
      const price = Number(value);
      return Number.isFinite(price) && price > 0 && price < 1 ? price : null;
    };
    this.clobLivePriceHints[side] = {
      bestBid: readPrice(message.best_bid ?? message.bestBid),
      bestAsk: readPrice(message.best_ask ?? message.bestAsk),
      updatedAt: now,
      exchangeAt: timestamp,
    };
    return true;
  }
  liveQuotesSnapshot(timeframe = this.timeframes[0]) {
    const now = this.now();
    const record = this.records[timeframe];
    const market = record?.market;
    const quotes = Object.fromEntries(SIDES.map(side => {
      const hint = this.clobLivePriceHints[side];
      const bookQuote = record?.quotes?.[side];
      const quoteHint = hint && (!bookQuote || hint.exchangeAt >= bookQuote.exchangeAt)
        ? hint : bookQuote;
      const fresh = market && quoteHint
        && quoteHint.exchangeAt <= now && now - quoteHint.exchangeAt <= 3_000
        && quoteHint.updatedAt <= now && now - quoteHint.updatedAt <= 3_000;
      return [side, fresh ? {
        bestBid: quoteHint.bestBid,
        bestAsk: quoteHint.bestAsk,
        updatedAt: quoteHint.updatedAt,
        exchangeAt: quoteHint.exchangeAt,
      } : null];
    }));
    return {
      now,
      windowStart: market ? Number(market.start) : null,
      websocket: {
        status: this.clobQuoteWebSocket.status,
        connectedAt: this.clobQuoteWebSocket.connectedAt,
        lastMessageAt: this.clobQuoteWebSocket.lastMessageAt,
        lastBookAt: this.clobQuoteWebSocket.lastBookAt,
        reconnectCount: this.clobQuoteWebSocket.reconnectCount || 0,
        error: this.clobQuoteWebSocket.error,
      },
      quotes,
    };
  }
  mark(position, q, now) {
    if (!q || now-q.updatedAt > 5000 || q.tokenId !== position.tokenId) return null;
    let left = position.shares, value = 0;
    for (const l of q.bids) {
      const n = Math.min(left, l.size);
      value += n*l.price - n*position.feeRate*Math.pow(l.price*(1-l.price), position.feeExponent);
      left -= n;
      if (left < .000001) break;
    }
    return { at: q.updatedAt, bid: q.bestBid, value: left < .000001 ? value : null,
      partialValue: value, unpricedShares: left };
  }
  consider(tf, now) {
    const r = this.records[tf], m = r.market, a = this.accounts[tf];
    if (!m || now < m.start || now >= m.end) {
      r.pending = null; r.status = 'Waiting for current window'; return;
    }
    const held = a.positions.find(p => p.windowStart === m.start);
    if (held) { r.pending = null; this.stopPosition(held, r, a, now); return; }
    if ([...a.positions, ...a.history].some(p => p.windowStart === m.start)) {
      r.pending = null; r.status = 'Entry used for this window'; return;
    }
    const fresh = side => {
      const q = r.quotes[side];
      return q && now-q.updatedAt <= 3000 && q.tokenId === m.tokens[side];
    };
    const candidates = SIDES.filter(s => fresh(s) && r.quotes[s].bestAsk >= STRATEGY.entryAsk);
    if (candidates.length !== 1) {
      r.pending = null; r.status = candidates.length ? 'Ambiguous books: both asks above trigger' : 'Waiting for either best ask ≥ $0.94'; return;
    }
    const side = candidates[0];
    const q = r.quotes[side];
    if (!q || now-q.updatedAt > 3000 || q.tokenId !== m.tokens[side]) {
      r.pending = null; r.status = 'Waiting for a fresh matching executable book'; return;
    }
    const feeRate = m.feesEnabled === false ? 0 : Number(m.feeSchedule?.rate);
    const feeExponent = m.feesEnabled === false ? 1 : Number(m.feeSchedule?.exponent);
    const plan = buyPlan(q, a.cash, feeRate, feeExponent);
    if (!plan) { r.pending = null; r.status = 'Waiting for cash, valid fees and executable depth for exactly 300 shares'; return; }
    if (!r.pending || r.pending.side !== side) {
      r.pending = { side, at: now, bookAt: q.updatedAt };
      r.status = '94¢ trigger; waiting for a later book after execution latency'; return;
    }
    if (now-r.pending.at < STRATEGY.latencyMs || q.updatedAt <= r.pending.bookAt) return;
    const position = { id: `${tf}-${m.start}`, timeframe: tf, marketId: m.id, marketSlug: m.slug,
      title: m.title, tokenId: m.tokens[side], side, windowStart: m.start, windowEnd: m.end,
      ...plan, feeRate, feeExponent, initialShares: plan.shares, initialCost: plan.cost,
      entryFees: plan.fees, exitFees: 0, proceeds: 0, sales: [],
      openedAt: now, mark: null, status: 'OPEN' };
    a.cash -= plan.cost+plan.fees;
    position.mark = this.mark(position, q, now);
    a.positions.unshift(position);
    this.dirty = true;
    r.pending = null; r.status = 'Filled 300 shares; stop at 90¢ bid or hold to settlement';
    this.log(`${tf} ${side}: 300 shares at $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees.`);
  }
  stopPosition(p, r, a, now) {
    const q = r.quotes[p.side];
    r.status = p.stopTriggeredAt ? 'Stop triggered; selling remaining shares at available bids' : 'Holding; stop at 90¢ bid / target $1 settlement';
    if (!q || now-q.updatedAt > 3000 || q.tokenId !== p.tokenId) return;
    if (!p.stopTriggeredAt) {
      if (q.bestBid == null || q.bestBid > STRATEGY.stopBid) return;
      p.stopTriggeredAt = now; p.stopBookAt = q.updatedAt;
      p.status = 'STOP_PENDING'; this.dirty = true; return;
    }
    // Once triggered, keep liquidating even if the bid rebounds.
    if (now-p.stopTriggeredAt < STRATEGY.latencyMs || q.updatedAt <= p.stopBookAt) return;
    const fills = [];
    p.stopDepth = p.stopDepth || {};
    for (const l of q.bids) {
      const key = String(l.price);
      const d = p.stopDepth[key] || { seen: 0, available: 0 };
      d.available = Math.min(l.size, d.available + Math.max(0,l.size-d.seen));
      d.seen = l.size; p.stopDepth[key] = d;
      const n = Math.min(p.shares, d.available);
      if (n <= .000001) continue;
      const fee = Number((n*p.feeRate*Math.pow(l.price*(1-l.price),p.feeExponent)).toFixed(5));
      const proceeds = n*l.price-fee;
      p.shares -= n; d.available -= n; p.exitFees += fee; p.fees += fee; p.proceeds += proceeds; a.cash += proceeds;
      fills.push({price:l.price,shares:n,fee,at:now});
    }
    for (const [price,d] of Object.entries(p.stopDepth)) {
      if (!q.bids.some(l=>String(l.price)===price)) { d.seen=0; d.available=0; }
    }
    p.sales.push(...fills); p.stopBookAt = q.updatedAt; p.mark = this.mark(p,q,now);
    if (fills.length) this.dirty = true;
    if (p.shares <= .000001) {
      p.shares = 0; p.closedAt = now; p.exitPrice = (p.proceeds+p.exitFees)/p.initialShares;
      p.pnl = p.proceeds-p.cost-p.entryFees; p.payout = p.proceeds;
      p.status = 'STOPPED'; p.shares = p.initialShares; p.mark = null;
      a.positions = a.positions.filter(x=>x.id!==p.id); a.history.unshift(p);
      r.status = 'Stopped; entry used for this window';
      this.log(`5m ${p.side} STOP: ${p.pnl>=0?'+':''}$${p.pnl.toFixed(2)} net.`);
    }
  }
  async settle(now) {
    if (now-this.lastSettlement < 10000) return;
    this.lastSettlement = now;
    for (const a of Object.values(this.accounts)) {
      for (const p of [...a.positions]) {
        if (now < p.windowEnd) continue;
        p.status = 'AWAITING_RESOLUTION'; p.mark = null;
        try {
          const market = await this.data.getMarket(p.marketId);
          if (String(market.id) !== String(p.marketId)) throw new Error('Resolution market mismatch');
          const winner = this.data.resolvedWinner(market);
          if (!winner) continue;
          const payout = winner === p.side ? p.shares : 0;
          p.closedAt = this.now(); p.exitPrice = winner === p.side ? 1 : 0;
          p.winner = winner; p.payout = payout+(p.proceeds || 0);
          p.pnl = p.payout-p.cost-(p.entryFees ?? p.fees); p.status = 'RESOLVED';
          p.settlementPrice = p.exitPrice;
          p.exitPrice = (p.payout+(p.exitFees || 0))/(p.initialShares || p.shares);
          p.shares = p.initialShares || p.shares;
          a.cash += payout;
          a.positions = a.positions.filter(item => item.id !== p.id);
          a.history.unshift(p);
          this.dirty = true;
          this.log(`${p.timeframe} ${p.side} resolved ${winner}: ${p.pnl>=0?'+':''}$${p.pnl.toFixed(2)} after fees.`);
        } catch (e) { this.lastError = `Resolution: ${e.message}`; }
      }
    }
  }
  account(tf, now) {
    const a = this.accounts[tf];
    let value = 0, complete = true;
    const positions = a.positions.map(p => {
      const mark = now < p.windowEnd && p.mark && now-p.mark.at <= 5000 ? p.mark : null;
      if (mark?.value == null) complete = false;
      else value += mark.value;
      return { ...p, status: now >= p.windowEnd ? 'AWAITING_RESOLUTION' : p.status,
        mark, unrealizedPnl: mark?.value == null ? null : mark.value+(p.proceeds || 0)-p.cost-(p.entryFees ?? p.fees) };
    });
    const realizedPnl = a.history.reduce((s,p) => s+p.pnl, 0);
    return { initialCapital: a.initialCapital, cash: a.cash,
      settledBalance: a.initialCapital+realizedPnl, realizedPnl,
      equity: complete ? a.cash+value : null, knownPositionValue: value, valuationComplete: complete,
      unrealizedPnl: complete ? positions.reduce((s,p)=>s+p.unrealizedPnl,0) : null,
      fees: [...a.positions, ...a.history].reduce((s,p)=>s+p.fees,0),
      wins: a.history.filter(p=>p.pnl>0).length, losses: a.history.filter(p=>p.pnl<0).length,
      positions, history: a.history.slice(0,100), totalClosed: a.history.length,
      equityCurve: a.equityCurve.slice(-2000) };
  }
  async tick() {
    if (this.busy || !this.running) return;
    this.busy = true;
    this.lastError = null;
    try {
      await Promise.all(this.timeframes.map(async tf => {
        try { await this.refresh(tf, this.now()); }
        catch (e) { this.records[tf].status = e.message; this.lastError = e.message; }
      }));
      await this.settle(this.now());
      const now = this.now();
      if (now-this.lastSample >= 15000) {
        for (const tf of this.timeframes) {
          const a = this.accounts[tf], s = this.account(tf, now);
          a.equityCurve.push({ at: now, equity: s.equity, settledBalance: s.settledBalance });
          a.equityCurve = a.equityCurve.slice(-6000);
        }
        this.lastSample = now;
      }
      if (this.dirty || now-(this.lastSavedAt || 0) >= 15000) {
        await this.flushLedger(); this.dirty = false;
      }
      this.status = 'RUNNING';
    } catch (e) { this.status = 'ERROR'; this.lastError = e.message; }
    finally { this.busy = false; }
  }
  snapshot() {
    const now = this.now();
    const accounts = Object.fromEntries(this.timeframes.map(tf => [tf, this.account(tf, now)]));
    return { now, mode: 'PAPER', strategy: STRATEGY, status: this.status, lastError: this.lastError,
      accounts, markets: this.records, events: this.events,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError } };
  }
}
CalibratedBot.STRATEGY = STRATEGY;
module.exports = { CalibratedBot, buyPlan, quote };
