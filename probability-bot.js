'use strict';
const { CalibratedBot, quote } = require('./calibrated-bot');
const ProbabilityFeed = require('./probability-feed');
const SIDES = ['UP', 'DOWN'], EPS = 1e-6;
const VALIDATION_SAMPLE_LIMIT = 5000;
const STRATEGY = Object.freeze({
  id: 'invented-btc5m-timed-threshold-tpsl-v5',
  name: 'BTC 5m · Timed entries + TP/SL',
  mode: 'PAPER', timeframes: ['5m'], targetShares: 50,
  cheapThreshold: .40, expensiveThreshold: .50, intervalSeconds: 15,
  cheapPhaseStartSeconds: 0, cheapPhaseEndSeconds: 90,
  expensivePhaseStartSeconds: 105, expensivePhaseEndSeconds: 195,
  maxEntriesPerWindow: 14,
  takeProfitBid: .99, takeProfitAccountingPrice: 1, stopLossBid: .01,
  entriesPaused: false,
  model: 'Passive research comparator only; it does not select, block, or exit trades.',
  entrySelection: 'At scheduled slots, buy the initially cheaper side only below $0.40, then buy that same side only after it becomes the higher-priced side above $0.50.',
  exit: 'Before window close, a fresh best bid at or above $0.99 triggers synthetic paper take-profit credited at $1 per share; a fresh best bid at or below $0.01 triggers liquidation at available bids, net of fees. Any remaining shares wait for official resolution after window close. No model exits.',
  warning: 'Paper simulation only. The $0.99 take-profit is credited at a synthetic $1 per share without exit fees or depth simulation; it is not an executable return. Stop losses use visible bid depth and fees, so fills may be partial or below $0.01. Entries require fresh asks, visible depth, known fees, and available cash.',
});
const feesFor = m => ({
  rate: m.feesEnabled === false ? 0 : Number(m.feeSchedule?.rate),
  exponent: m.feesEnabled === false ? 1 : Number(m.feeSchedule?.exponent),
});
const validFees = f => Number.isFinite(f.rate) && f.rate >= 0 && f.rate <= 1
  && Number.isFinite(f.exponent) && f.exponent >= 0;
const unitFee = (price, f) => f.rate * (price * (1 - price)) ** f.exponent;

function fixedSharePlan(q, budget, f, allowPrice, targetShares = STRATEGY.targetShares) {
  if (!q || !validFees(f) || !(budget > 0) || typeof allowPrice !== 'function') return null;
  let shares = 0, cost = 0, fees = 0;
  const fills = [];
  for (const l of q.asks) {
    if (!allowPrice(l.price)) continue;
    const uf = unitFee(l.price, f);
    const n = Math.min(targetShares - shares, l.size, Math.max(0, budget - cost - fees - .00001) / (l.price + uf));
    if (n <= EPS) continue;
    const fee = Number((n * uf).toFixed(5));
    shares += n; cost += n * l.price; fees += fee; fills.push({ price: l.price, shares: n, fee });
    if (shares >= targetShares - EPS) break;
  }
  if (shares < targetShares - EPS || cost + fees > budget + EPS) return null;
  return { shares: targetShares, cost, fees, fills, entryPrice: cost / shares };
}

class ProbabilityBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.feed = options.feed || new ProbabilityFeed({ now: this.now });
    this.entriesPaused = options.entriesPaused ?? STRATEGY.entriesPaused;
    this.validationSamples = [];
    this.validationError = null;
    this.windowSchedules = {};
    this.ledgerReset = null;
    this.referenceKey = null; this.tradeSequence = 0;
    for (const r of Object.values(this.records)) { r.decision = null; r.model = null; r.lastExitAt = 0; }
  }
  start() { this.feed.start(); super.start(); }
  stop() { this.feed.stop(); super.stop(); }
  async refresh(tf, now) {
    await this.feed.refreshHistory();
    // The inherited refresh only discovers current BTC 5m, fetches/normalizes books,
    // marks holdings, and calls our overridden consider. Its old entry/stop rules are never called.
    await super.refresh(tf, now);
    const r = this.records[tf];
    if (r.market) {
      await this.feed.refreshReference(r.market);
      this.consider(tf, this.now());
    }
  }
  fresh(q, m, side, now) {
    return q && q.tokenId === m.tokens[side] && q.updatedAt <= now && now - q.updatedAt <= 3000
      && q.exchangeAt <= now && now - q.exchangeAt <= 3000 && q.updatedAt >= m.start
      && new Set(q.asks.map(l => l.price)).size === q.asks.length
      && new Set(q.bids.map(l => l.price)).size === q.bids.length;
  }
  entryBook(r, m, side) {
    const q = r.quotes[side];
    r.entryDepths = r.entryDepths || {};
    let d = r.entryDepths[side];
    if (!d || d.start !== m.start) d = r.entryDepths[side] = { start: m.start, at: 0, levels: {} };
    if (q.exchangeAt > d.at) {
      const next = {};
      for (const l of q.asks) {
        const old = d.levels[l.price];
        next[l.price] = { seen: l.size, available: old
          ? Math.min(l.size, old.available + Math.max(0, l.size - old.seen)) : l.size };
      }
      d.at = q.exchangeAt; d.levels = next;
    }
    return { ...q, asks: q.asks.map(l => ({ ...l, size: d.levels[l.price]?.available || 0 })) };
  }
  scheduleFor(m) {
    const key = String(m.start);
    if (!this.windowSchedules[key]) this.windowSchedules[key] = { windowStart: m.start, cheapSide: null, attempts: {} };
    return this.windowSchedules[key];
  }
  scheduledSlot(elapsedSeconds) {
    if (elapsedSeconds >= STRATEGY.cheapPhaseStartSeconds
      && elapsedSeconds <= STRATEGY.cheapPhaseEndSeconds) {
      const index = Math.min(6, Math.floor(elapsedSeconds / STRATEGY.intervalSeconds));
      return { phase: 'cheap', index, atSecond: index * STRATEGY.intervalSeconds };
    }
    if (elapsedSeconds >= STRATEGY.expensivePhaseStartSeconds
      && elapsedSeconds <= STRATEGY.expensivePhaseEndSeconds) {
      const index = Math.floor((elapsedSeconds - STRATEGY.expensivePhaseStartSeconds) / STRATEGY.intervalSeconds);
      return { phase: 'expensive', index, atSecond: STRATEGY.expensivePhaseStartSeconds + index * STRATEGY.intervalSeconds };
    }
    return null;
  }
  recordAttempt(schedule, key, attempt) {
    schedule.attempts[key] = attempt;
    const keys = Object.keys(this.windowSchedules);
    if (keys.length > 20) {
      keys.sort((a, b) => Number(a) - Number(b));
      for (const stale of keys.slice(0, keys.length - 20)) delete this.windowSchedules[stale];
    }
    this.dirty = true;
  }
  decide(r, action, reason, extra = {}) {
    r.status = reason; r.decision = { at: this.now(), action, reason, ...extra };
  }
  recordValidationForecast(tf, m, r, model, now) {
    if (tf !== '5m' || !m || model.status !== 'READY') return;
    const secondsRemaining = (m.end - now) / 1000;
    if (secondsRemaining < 60 || secondsRemaining > 120) return;
    if (this.validationSamples.some(sample => sample.windowStart === m.start)) return;
    const f = feesFor(m);
    const quotes = Object.fromEntries(SIDES.map(side => {
      const q = r.quotes[side], edge = r.edges[side];
      return [side, { bestBid: edge.bid, bestAsk: edge.ask, feePerShare: edge.feePerShare,
        fresh: edge.fresh, exchangeAt: q?.exchangeAt ?? null }];
    }));
    this.validationSamples.unshift({
      marketId: String(m.id), marketSlug: m.slug, windowStart: m.start, windowEnd: m.end,
      observedAt: now, secondsRemaining, probabilityUp: model.up, probabilityDown: model.down,
      lowerUp: model.lowerUp, lowerDown: model.lowerDown, uncertaintyMargin: model.uncertaintyMargin,
      spot: model.spot, beatPrice: model.beatPrice, feeRate: f.rate, feeExponent: f.exponent,
      quotes, winner: null, resolvedAt: null, lastResolutionCheckAt: 0,
      candidateWinner: null, candidateFirstSeenAt: null, confirmedAt: null,
    });
    this.validationSamples = this.validationSamples.slice(0, VALIDATION_SAMPLE_LIMIT);
    this.dirty = true;
  }
  validationSummary() {
    const resolved = this.validationSamples.filter(sample => sample.winner === 'UP' || sample.winner === 'DOWN');
    const summary = { enabled: true, entriesPaused: this.entriesPaused,
      sampleWindowSecondsRemaining: [60, 120], totalSamples: this.validationSamples.length,
      resolvedSamples: resolved.length, pendingSamples: this.validationSamples.length - resolved.length,
      lastResolutionError: this.validationError,
      recentSamples: this.validationSamples.slice(0, 20).map(sample => ({
        marketId: sample.marketId, marketSlug: sample.marketSlug, windowStart: sample.windowStart,
        observedAt: sample.observedAt, secondsRemaining: sample.secondsRemaining,
        probabilityUp: sample.probabilityUp, winner: sample.winner, resolvedAt: sample.resolvedAt,
        candidateWinner: sample.candidateWinner, candidateFirstSeenAt: sample.candidateFirstSeenAt,
        confirmedAt: sample.confirmedAt,
        lastResolutionCheckAt: sample.lastResolutionCheckAt, resolutionError: sample.resolutionError || null,
      })) };
    if (!resolved.length) return summary;
    const upRate = resolved.filter(sample => sample.winner === 'UP').length / resolved.length;
    const meanUp = resolved.reduce((sum, sample) => sum + sample.probabilityUp, 0) / resolved.length;
    const brierUp = resolved.reduce((sum, sample) => {
      const observed = sample.winner === 'UP' ? 1 : 0;
      return sum + (sample.probabilityUp - observed) ** 2;
    }, 0) / resolved.length;
    const accuracyAt50 = resolved.filter(sample => (sample.probabilityUp >= .5) === (sample.winner === 'UP')).length
      / resolved.length;
    return { ...summary, meanPredictedUp: meanUp, observedUpRate: upRate,
      brierScoreUp: brierUp, accuracyAt50 };
  }
  consider(tf, now) {
    const r = this.records[tf], m = r.market, a = this.accounts[tf];
    if (!m || now < m.start || now >= m.end || m.raw?.closed || m.raw?.acceptingOrders === false) {
      r.pending = null; this.decide(r, 'WAIT', 'Waiting for an open current BTC five-minute market.'); return;
    }
    // Risk exits run even when new entries are paused or the 195s entry cutoff has passed.
    if (this.manageExits(r, a, now)) { r.pending = null; return; }
    const model = r.model = this.feed.evaluate(m);
    const f = feesFor(m);
    r.edges = Object.fromEntries(SIDES.map(side => {
      const q = r.quotes[side], fair = model.status === 'READY' ? (side === 'UP' ? model.up : model.down) : null;
      const lower = model.status === 'READY' ? (side === 'UP' ? model.lowerUp : model.lowerDown) : null;
      const fresh = this.fresh(q, m, side, now);
      return [side, { probability: fair, lowerProbability: lower, bid: fresh ? q.bestBid : null,
        ask: fresh ? q.bestAsk : null, feePerShare: fresh && q.bestAsk != null && validFees(f) ? unitFee(q.bestAsk, f) : null,
        conservativeEdge: fresh && q.bestAsk != null && fair != null && validFees(f)
          ? lower - q.bestAsk - unitFee(q.bestAsk, f) : null, fresh: !!fresh }];
    }));
    this.recordValidationForecast(tf, m, r, model, now);
    if (this.entriesPaused) {
      r.pending = null;
      this.decide(r, 'WAIT', 'New paper entries are paused; TP/SL remains active on existing positions.');
      return;
    }
    const elapsedSeconds = (now - m.start) / 1000;
    if (elapsedSeconds > STRATEGY.expensivePhaseEndSeconds) {
      r.pending = null; this.decide(r, 'WAIT', 'Entry schedule ended after 195 seconds; no more trades this window.'); return;
    }
    const slot = this.scheduledSlot(elapsedSeconds);
    if (!slot) {
      r.pending = null;
      this.decide(r, 'WAIT', elapsedSeconds > STRATEGY.cheapPhaseEndSeconds
        && elapsedSeconds < STRATEGY.expensivePhaseStartSeconds
        ? 'Scheduled pause from 90 to 105 seconds; waiting for the expensive-side phase.'
        : 'Outside a scheduled entry slot.');
      return;
    }
    const schedule = this.scheduleFor(m);
    const slotKey = `${slot.phase}-${slot.index}`;
    if (schedule.attempts[slotKey]) {
      r.pending = null;
      const prior = schedule.attempts[slotKey];
      this.decide(r, 'WAIT', `Slot ${slot.atSecond}s already ${prior.status.toLowerCase()}: ${prior.reason}`, {
        side: prior.side || schedule.cheapSide, phase: slot.phase, scheduledSecond: slot.atSecond,
      });
      return;
    }
    const up = r.quotes.UP, down = r.quotes.DOWN;
    if (!this.fresh(up, m, 'UP', now) || !this.fresh(down, m, 'DOWN', now)
      || up.bestAsk == null || down.bestAsk == null) {
      r.pending = null;
      this.decide(r, 'WAIT', `Slot ${slot.atSecond}s is waiting for fresh two-sided asks.`, {
        phase: slot.phase, scheduledSecond: slot.atSecond,
      });
      return;
    }
    if (slot.phase === 'cheap' && !schedule.cheapSide) {
      if (up.bestAsk < down.bestAsk) schedule.cheapSide = 'UP';
      else if (down.bestAsk < up.bestAsk) schedule.cheapSide = 'DOWN';
      if (schedule.cheapSide) this.dirty = true;
    }
    if (!schedule.cheapSide) {
      const reason = 'No unique cheaper side is available to lock for this window.';
      this.recordAttempt(schedule, slotKey, { status: 'SKIPPED', reason, at: now, phase: slot.phase, atSecond: slot.atSecond });
      this.decide(r, 'WAIT', reason, { phase: slot.phase, scheduledSecond: slot.atSecond });
      return;
    }
    const side = schedule.cheapSide, q = r.quotes[side], other = r.quotes[side === 'UP' ? 'DOWN' : 'UP'];
    const threshold = slot.phase === 'cheap' ? STRATEGY.cheapThreshold : STRATEGY.expensiveThreshold;
    const qualifies = slot.phase === 'cheap'
      ? q.bestAsk < threshold && q.bestAsk < other.bestAsk
      : q.bestAsk > threshold && q.bestAsk > other.bestAsk;
    if (!qualifies) {
      const reason = slot.phase === 'cheap'
        ? `${side} ask must be below $${threshold.toFixed(2)} and lower than the opposite ask.`
        : `${side} ask must be above $${threshold.toFixed(2)} and higher than the opposite ask.`;
      this.recordAttempt(schedule, slotKey, { status: 'SKIPPED', reason, at: now, phase: slot.phase, atSecond: slot.atSecond, side, ask: q.bestAsk });
      this.decide(r, 'WAIT', `Slot ${slot.atSecond}s skipped: ${reason}`, {
        side, phase: slot.phase, scheduledSecond: slot.atSecond, ask: q.bestAsk,
      });
      return;
    }
    if (!validFees(f)) {
      const reason = 'Market taker fee schedule is unavailable; fixed-size order skipped.';
      this.recordAttempt(schedule, slotKey, { status: 'SKIPPED', reason, at: now, phase: slot.phase, atSecond: slot.atSecond, side, ask: q.bestAsk });
      r.pending = null; this.decide(r, 'WAIT', reason, { side, phase: slot.phase, scheduledSecond: slot.atSecond }); return;
    }
    const depthBook = this.entryBook(r, m, side);
    const allowPrice = slot.phase === 'cheap'
      ? price => price < STRATEGY.cheapThreshold
      : price => price > STRATEGY.expensiveThreshold;
    const plan = fixedSharePlan(depthBook, a.cash, f, allowPrice);
    if (!plan) {
      const fullDepthPlan = fixedSharePlan(depthBook, Number.MAX_VALUE, f, allowPrice);
      const reason = fullDepthPlan && a.cash + EPS < fullDepthPlan.cost + fullDepthPlan.fees
        ? 'Insufficient available paper cash for a full 50-share order.'
        : 'Insufficient fresh visible ask depth under the phase price gate for a full 50-share order.';
      this.recordAttempt(schedule, slotKey, { status: 'SKIPPED', reason, at: now, phase: slot.phase, atSecond: slot.atSecond, side, ask: q.bestAsk });
      r.pending = null; this.decide(r, 'WAIT', `Slot ${slot.atSecond}s skipped: ${reason}`, {
        side, phase: slot.phase, scheduledSecond: slot.atSecond, cash: a.cash,
      }); return;
    }
    const entryReason = `${slot.phase} phase, ${slot.atSecond}s slot: ${slot.phase === 'cheap'
      ? 'initially cheaper side ask below $0.40'
      : 'same side ask above $0.50 and now more expensive'}.`;
    const position = {
      id: `timed-${m.start}-${slot.phase}-${slot.index}-${++this.tradeSequence}`, timeframe: tf,
      marketId: m.id, marketSlug: m.slug, title: m.title, tokenId: m.tokens[side],
      side, windowStart: m.start, windowEnd: m.end,
      ...plan, initialShares: plan.shares, initialCost: plan.cost, entryFees: plan.fees,
      exitFees: 0, proceeds: 0, sales: [], feeRate: f.rate, feeExponent: f.exponent,
      openedAt: now, mark: null, status: 'OPEN', entryProbability: null,
      entryReason, entryAllInPrice: (plan.cost + plan.fees) / plan.shares,
      entryUncertainty: null, lastProbability: null,
      scheduledPhase: slot.phase, scheduledSecond: slot.atSecond,
    };
    a.cash -= plan.cost + plan.fees; a.positions.unshift(position);
    for (const fill of plan.fills) r.entryDepths[side].levels[fill.price].available -= fill.shares;
    position.mark = this.mark(position, q, now);
    this.recordAttempt(schedule, slotKey, {
      status: 'FILLED', reason: entryReason, at: now, phase: slot.phase,
      atSecond: slot.atSecond, side, ask: q.bestAsk, positionId: position.id,
      shares: plan.shares, entryPrice: plan.entryPrice,
    });
    r.pending = null; this.dirty = true;
    this.decide(r, 'BOUGHT', `Bought exactly 50 ${side} shares for the ${slot.atSecond}s ${slot.phase} slot at VWAP $${plan.entryPrice.toFixed(4)}.`, {
      side, phase: slot.phase, scheduledSecond: slot.atSecond, shares: plan.shares, entryPrice: plan.entryPrice,
    });
    this.log(`${side} BUY 50 shares for ${slot.phase} slot ${slot.atSecond}s at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}.`);
  }
  exitBook(r, m, side) {
    const q = r.quotes[side];
    r.exitDepths = r.exitDepths || {};
    let d = r.exitDepths[side];
    if (!d || d.start !== m.start) d = r.exitDepths[side] = { start: m.start, at: 0, levels: {} };
    if (q.exchangeAt > d.at) {
      const next = {};
      for (const l of q.bids) {
        const old = d.levels[l.price];
        next[l.price] = { seen: l.size, available: old
          ? Math.min(l.size, old.available + Math.max(0, l.size - old.seen)) : l.size };
      }
      d.at = q.exchangeAt; d.levels = next; this.dirty = true;
    }
    return d;
  }
  closePaperPosition(p, r, a, now, status) {
    p.closedAt = now; p.status = status; p.payout = p.proceeds;
    p.exitPrice = (p.proceeds + p.exitFees) / p.initialShares;
    p.pnl = p.proceeds - p.cost - p.entryFees;
    p.shares = p.initialShares; p.mark = null;
    a.positions = a.positions.filter(x => x.id !== p.id); a.history.unshift(p);
    this.dirty = true;
    this.decide(r, 'SOLD', `${p.side} ${status === 'TAKE_PROFIT' ? 'take-profit credited at synthetic $1/share' : 'stop-loss filled at available bids'}; net P&L $${p.pnl.toFixed(2)}.`, { side: p.side });
    this.log(`${p.side} ${status}: ${p.initialShares} shares closed; net P&L $${p.pnl.toFixed(2)}.`);
  }
  manageExits(r, a, now) {
    let handled = false;
    for (const p of [...a.positions]) {
      if (p.marketId !== r.market.id || p.windowStart !== r.market.start
        || now >= p.windowEnd || now < p.windowStart || !(p.shares > EPS)) continue;
      const q = r.quotes[p.side];
      if (!this.fresh(q, r.market, p.side, now) || !Number.isFinite(q.bestBid)) continue;
      if (p.exitIntent?.type !== 'STOP_LOSS' && q.bestBid >= STRATEGY.takeProfitBid) {
        const shares = p.shares, proceeds = shares * STRATEGY.takeProfitAccountingPrice;
        p.proceeds += proceeds; a.cash += proceeds;
        p.sales.push({ at: now, shares, price: 1, fee: 0, triggerBid: q.bestBid, synthetic: true });
        p.exitReason = 'TAKE_PROFIT_099_SYNTHETIC_1';
        p.takeProfitSynthetic = true; p.triggerBid = q.bestBid;
        this.closePaperPosition(p, r, a, now, 'TAKE_PROFIT'); handled = true;
        continue;
      }
      if (!p.exitIntent && q.bestBid <= STRATEGY.stopLossBid) {
        p.exitIntent = { type: 'STOP_LOSS', triggeredAt: now, triggerBid: q.bestBid };
        p.status = 'STOP_PENDING'; p.exitReason = 'STOP_LOSS_001'; this.dirty = true;
      }
      if (p.exitIntent?.type !== 'STOP_LOSS') continue;
      handled = true;
      const depth = this.exitBook(r, r.market, p.side);
      for (const l of q.bids) {
        const available = depth.levels[l.price]?.available || 0;
        const shares = Math.min(p.shares, available);
        if (shares <= EPS) continue;
        const fee = Number((shares * unitFee(l.price, { rate: p.feeRate, exponent: p.feeExponent })).toFixed(5));
        const proceeds = shares * l.price - fee;
        p.shares -= shares; depth.levels[l.price].available -= shares;
        p.exitFees += fee; p.fees += fee; p.proceeds += proceeds; a.cash += proceeds;
        p.sales.push({ at: now, price: l.price, shares, fee });
        this.dirty = true;
      }
      p.mark = this.mark(p, q, now);
      if (p.shares <= EPS) this.closePaperPosition(p, r, a, now, 'STOPPED');
      else this.decide(r, 'HOLD', `Stop-loss triggered on ${p.side}; ${p.shares.toFixed(2)} shares remain while waiting for fresh bid liquidity.`, { side: p.side });
    }
    return handled;
  }
  managePosition(p, r, a, now) {
    return this.manageExits(r, a, now);
  }
  stopPosition(p, r, a, now) {
    return this.manageExits(r, a, now);
  }
  async settle(now) {
    await super.settle(now);
    let changed = false;
    for (const sample of this.validationSamples) {
      const checkInterval = sample.winner === 'UP' || sample.winner === 'DOWN' ? 120000 : 30000;
      if (now < sample.windowEnd || now - (sample.lastResolutionCheckAt || 0) < checkInterval) continue;
      sample.lastResolutionCheckAt = now;
      changed = true;
      try {
        const market = await this.data.getMarket(sample.marketId);
        if (!market || (String(market.id) !== sample.marketId && market.slug !== sample.marketSlug)) {
          sample.resolutionError = 'Official market identity did not match the recorded forecast.';
          this.validationError = sample.resolutionError;
          sample.candidateWinner = null; sample.candidateFirstSeenAt = null;
          if (sample.winner) { sample.winner = null; sample.resolvedAt = null; sample.confirmedAt = null; }
          continue;
        }
        this.validationError = null;
        const winner = this.data.resolvedWinner(market);
        if (winner === 'UP' || winner === 'DOWN') {
          if (sample.candidateWinner === winner && Number.isFinite(sample.candidateFirstSeenAt)
            && now - sample.candidateFirstSeenAt >= 30000) {
            const newlyConfirmed = sample.winner !== winner;
            sample.winner = winner;
            sample.resolvedAt = sample.resolvedAt || this.now();
            sample.confirmedAt = this.now();
            sample.resolutionError = null;
            if (newlyConfirmed) this.log(`Validation forecast ${sample.marketSlug} officially confirmed ${winner}.`);
          } else {
            sample.candidateWinner = winner;
            sample.candidateFirstSeenAt = now;
            if (sample.winner) { sample.winner = null; sample.resolvedAt = null; sample.confirmedAt = null; }
            sample.resolutionError = 'Official result seen once; awaiting a second consistent closed-market check.';
          }
        } else {
          sample.candidateWinner = null; sample.candidateFirstSeenAt = null;
          if (sample.winner) { sample.winner = null; sample.resolvedAt = null; sample.confirmedAt = null; }
          sample.resolutionError = 'Official market is not closed or has no final outcome.';
        }
      } catch (error) {
        sample.resolutionError = String(error?.message || 'Official outcome lookup failed.').slice(0, 180);
        this.validationError = sample.resolutionError;
      }
    }
    if (changed) this.dirty = true;
  }
  restoreLedger(saved) {
    if (saved.strategyId !== STRATEGY.id || !saved.accounts?.['5m']) throw new Error('Wrong probability ledger.');
    const a = saved.accounts['5m'];
    if (!Array.isArray(a.positions) || !Array.isArray(a.history) || !Array.isArray(a.equityCurve)
      || a.initialCapital !== 1500 || !Number.isFinite(a.cash) || a.cash < -EPS)
      throw new Error('Invalid probability paper account.');
    const ids = new Set();
    let cash = 1500;
    for (const p of [...a.positions, ...a.history]) {
      if (ids.has(p.id) || !SIDES.includes(p.side) || !(p.initialShares >= 5 - EPS)
        || p.initialShares > 50 + EPS || !Number.isFinite(p.cost) || !Number.isFinite(p.entryFees)
        || !Number.isFinite(p.proceeds) || !Number.isFinite(p.exitFees)
        || !validFees({ rate: p.feeRate, exponent: p.feeExponent }))
        throw new Error('Invalid or duplicated probability position.');
      ids.add(p.id); cash -= p.cost + p.entryFees;
      cash += a.positions.includes(p) ? p.proceeds : p.payout;
    }
    if (Math.abs(cash - a.cash) > .0001) throw new Error('Probability ledger cash reconciliation failed.');
    this.accounts = saved.accounts; this.events = saved.events || [];
    this.ledgerReset = saved.ledgerReset || null;
    this.tradeSequence = saved.tradeSequence || 0;
    this.validationSamples = (Array.isArray(saved.validationSamples) ? saved.validationSamples : [])
      .filter(sample => sample && Number.isFinite(sample.windowStart) && Number.isFinite(sample.windowEnd)
        && Number.isFinite(sample.probabilityUp) && sample.probabilityUp >= 0 && sample.probabilityUp <= 1
        && Number.isFinite(sample.probabilityDown) && sample.probabilityDown >= 0 && sample.probabilityDown <= 1)
      .slice(0, VALIDATION_SAMPLE_LIMIT);
    this.windowSchedules = {};
    for (const [key, value] of Object.entries(saved.windowSchedules || {})) {
      if (!value || !Number.isFinite(value.windowStart)
        || ![null, 'UP', 'DOWN'].includes(value.cheapSide)) continue;
      const attempts = Object.fromEntries(Object.entries(value.attempts || {}).filter(([slot, attempt]) =>
        /^(cheap|expensive)-[0-6]$/.test(slot) && attempt
        && ['FILLED', 'SKIPPED'].includes(attempt.status)));
      this.windowSchedules[key] = { windowStart: value.windowStart, cheapSide: value.cheapSide, attempts };
    }
    const r = this.records['5m'];
    r.lastExitAt = Math.max(0, ...a.history.map(p => p.closedAt || 0));
    r.entryDepths = saved.entryDepths || {};
    r.exitDepths = saved.exitDepths || {};
  }
  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({ strategyId: STRATEGY.id, accounts: this.accounts,
      events: this.events, tradeSequence: this.tradeSequence,
      entryDepths: this.records['5m'].entryDepths || {}, validationSamples: this.validationSamples,
      exitDepths: this.records['5m'].exitDepths || {}, ledgerReset: this.ledgerReset,
      windowSchedules: this.windowSchedules,
      savedAt: this.now() }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try { await write; this.lastSavedAt = this.now(); this.persistenceError = null; }
    catch (e) { this.persistenceError = e.message; throw e; }
  }
  snapshot() {
    const state = super.snapshot();
    const market = this.records['5m'].market;
    const schedule = market ? this.windowSchedules[String(market.start)] || {
      windowStart: market.start, cheapSide: null, attempts: {},
    } : null;
    const attempts = schedule ? Object.values(schedule.attempts || {}) : [];
    const sideHoldings = Object.fromEntries(SIDES.map(side => {
      const ps = state.accounts['5m'].positions.filter(p => p.side === side);
      const shares = ps.reduce((sum, p) => sum + p.shares, 0);
      const currentWindowShares = ps.filter(p => p.windowStart === market?.start).reduce((sum, p) => sum + p.shares, 0);
      const q = this.records['5m'].quotes[side], fresh = market && this.fresh(q, market, side, state.now);
      return [side, { shares, averageEntryPrice: shares > EPS
        ? ps.reduce((sum, p) => sum + p.entryPrice * p.shares, 0) / shares : null,
        currentWindowShares, priorWindowShares: shares - currentWindowShares,
        liveAsk: fresh ? q.bestAsk : null, liveBid: fresh ? q.bestBid : null,
        priceAt: fresh ? q.updatedAt : null }];
    }));
    return { ...state, strategy: { ...STRATEGY, entriesPaused: this.entriesPaused }, feed: this.feed.snapshot(),
      sideHoldings, ledgerReset: this.ledgerReset,
      model: this.records['5m'].model, validation: this.validationSummary(),
      schedule: schedule ? { ...schedule, filledSlots: attempts.filter(x => x.status === 'FILLED').length,
        skippedSlots: attempts.filter(x => x.status === 'SKIPPED').length } : null,
      risk: { availableCash: this.accounts['5m'].cash, targetShares: STRATEGY.targetShares,
        maxEntriesPerWindow: STRATEGY.maxEntriesPerWindow,
        filledSlotsThisWindow: attempts.filter(x => x.status === 'FILLED').length } };
  }
}
ProbabilityBot.STRATEGY = STRATEGY;
module.exports = { ProbabilityBot, STRATEGY, fixedSharePlan, quote };
