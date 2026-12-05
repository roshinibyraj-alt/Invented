'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const { planPurchase } = require('./rotating-box-bot');
const BinanceTickFeed = require('./binance-tick-feed');
const { STRATEGY, WINDOW_MS, evaluate } = require('./wick-reclaim-strategy');
const { WickThresholdShadow } = require('./wick-threshold-shadow');
const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const RESET_REQUEST_ID = 'wick-reclaim-fresh-paper-20261205-v1';

function validFeeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

class WickReclaimBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.spotFeed = options.spotFeed || new BinanceTickFeed({ now: this.now });
    this.windowTrades = {};
    this.pendingEntry = null;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.lastSignal = null;
    this.thresholdShadow = new WickThresholdShadow({ now: this.now });
  }

  start() {
    void Promise.resolve(this.spotFeed.start()).catch(error => {
      this.lastError = `Binance feed: ${error.message}`;
    });
    super.start();
  }

  stop() {
    super.stop();
    this.spotFeed.stop();
  }

  currentSignal(market, now) {
    return evaluate({ spot: this.spotFeed.snapshot(), windowStart: market.start, now });
  }

  windowState(start) {
    const key = String(start);
    if (!this.windowTrades[key]) {
      this.windowTrades[key] = {
        windowStart: start, entries: 0, reversals: 0, initialSide: null,
        status: 'WAITING', lastEntryAt: null, reversalReadyAt: null,
      };
    }
    const keys = Object.keys(this.windowTrades).sort((a, b) => Number(a) - Number(b));
    for (const old of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowTrades[old];
    return this.windowTrades[key];
  }

  setStatus(record, action, reason, extra = {}) {
    record.status = reason;
    record.wickSignal = this.lastSignal;
    record.decision = {
      at: this.now(), windowStart: record.market?.start ?? null,
      action, reason, ...extra,
    };
  }

  freshQuote(record, market, side, now) {
    const q = record.quotes[side];
    return !!q && q.tokenId === market.tokens[side]
      && Number.isFinite(q.bestAsk)
      && q.updatedAt <= now && now - q.updatedAt <= 3000
      && q.exchangeAt <= now + 1000 && now - q.exchangeAt <= 10_000;
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    const account = this.accounts[timeframe];
    if (timeframe !== '5m' || !record || !market || !account
      || now < market.start || now >= market.end) {
      if (record) {
        record.wickSignal = null;
        record.decision = null;
        record.status = 'Waiting for the current 5-minute market';
      }
      if (this.pendingEntry && this.pendingEntry.windowStart !== market?.start) this.pendingEntry = null;
      return;
    }

    const state = this.windowState(market.start);
    const spot = this.spotFeed.snapshot();
    const signal = evaluate({ spot, windowStart: market.start, now });
    this.lastSignal = signal;
    record.wickSignal = signal;
    if (this.thresholdShadow.consider({
      spot, market, record, baselineSignal: signal, baseAccount: account, now,
    })) this.dirty = true;
    const held = account.positions.find(position => position.windowStart === market.start);

    if (held) {
      if (this.pendingEntry?.windowStart === market.start) this.pendingEntry = null;
      this.manageHeldPosition(held, record, market, state, signal, now);
      return;
    }

    this.manageEntry(record, market, state, signal, now);
  }

  manageHeldPosition(position, record, market, state, signal, now) {
    const oppositeSignal = signal.ready && signal.side !== position.side;
    const reason = oppositeSignal
      ? `Opposite ${signal.side} wick observed; it does not exit or reverse this position. Holding ${position.side} to official resolution.`
      : `Holding ${position.side} to official market resolution; wick signals do not exit open positions.`;
    state.status = 'HOLDING';
    this.setStatus(record, 'HOLD', reason, {
      side: position.side, signalSide: signal.side || null, positionId: position.id,
    });
  }

  manageEntry(record, market, state, signal, now) {
    const pending = this.pendingEntry;
    const side = signal.ready ? signal.side : null;

    if (pending && pending.windowStart === market.start) {
      const q = record.quotes[pending.side];
      if (!signal.ready || signal.side !== pending.side) {
        this.pendingEntry = null;
        state.status = 'WAITING';
        this.dirty = true;
        this.setStatus(record, 'WAIT', 'Wick setup faded during execution latency; entry cancelled.', {
          side: pending.side,
        });
        return;
      }
      if (!this.freshQuote(record, market, pending.side, now) || !q || q.updatedAt <= pending.bookAt) {
        if (now - pending.requestedAt <= 5000) {
          this.setStatus(record, 'PENDING', 'Wick setup is valid; waiting for a fresh post-latency Polymarket book.', {
            side: pending.side, dueAt: pending.dueAt,
          });
          return;
        }
        this.pendingEntry = null;
        state.status = 'WAITING';
        this.setStatus(record, 'WAIT', 'No fresh post-latency book; no entry was assumed.', { side: pending.side });
        return;
      }
      if (now < pending.dueAt) {
        this.setStatus(record, 'PENDING', 'Wick setup reached; waiting 500 ms before entry.', {
          side: pending.side, dueAt: pending.dueAt,
        });
        return;
      }
      if (q.bestAsk >= STRATEGY.maxEntryAsk) {
        this.pendingEntry = null;
        state.status = 'WAITING';
        this.dirty = true;
        this.setStatus(record, 'WAIT', `${pending.side} ask reached $0.40 during latency; no fill because the gate is strictly below $0.40.`, {
          side: pending.side, bestAsk: q.bestAsk,
        });
        return;
      }
      this.executeEntry(record, market, state, pending, q, now);
      return;
    }

    if (state.entries >= STRATEGY.maxEntriesPerWindow) {
      this.setStatus(record, 'WAIT', 'One entry was already used this 5-minute window; no re-entry or reversal is allowed.', {
        side: signal.side || null,
      });
      return;
    }
    if (!side) {
      this.setStatus(record, 'WAIT', signal.reason || 'Waiting for a measured BTC wick and snapback.', {
        signalSide: signal.side || null,
      });
      return;
    }
    if (!this.freshQuote(record, market, side, now)) {
      this.setStatus(record, 'WAIT', `${side} wick setup detected; waiting for a fresh matching Polymarket book.`, {
        side,
      });
      return;
    }
    const q = record.quotes[side];
    if (q.bestAsk >= STRATEGY.maxEntryAsk) {
      this.setStatus(record, 'WAIT', `${side} wick setup detected, but ask is ${q.bestAsk.toFixed(3)}; waiting for an ask below $0.40.`, {
        side, bestAsk: q.bestAsk,
      });
      return;
    }
    this.pendingEntry = {
      windowStart: market.start, side, requestedAt: now,
      dueAt: now + STRATEGY.submissionLatencyMs,
      bookAt: q.updatedAt, signalId: signal.signalId,
      isReversal: false,
    };
    state.status = 'ENTRY_PENDING';
    this.dirty = true;
    this.setStatus(record, 'PENDING', `${side} wick setup and ask below $0.40; waiting 500 ms before entry.`, {
      side, dueAt: this.pendingEntry.dueAt, isReversal: false,
    });
  }

  executeEntry(record, market, state, pending, q, now) {
    const account = this.accounts['5m'];
    const fees = validFeeSchedule(market);
    if (!fees) {
      this.pendingEntry = null;
      state.status = 'WAITING';
      this.setStatus(record, 'WAIT', 'Official Polymarket fee schedule unavailable; no entry.', { side: pending.side });
      return;
    }
    const plan = planPurchase({
      asks: (q.asks || []).filter(level => Number.isFinite(level.price) && level.price < STRATEGY.maxEntryAsk),
      cash: account.cash, threshold: STRATEGY.maxEntryAsk,
      baseShares: STRATEGY.baseShares, profitBudget: 0, fees,
    });
    if (!plan) {
      this.pendingEntry = null;
      state.status = 'NO_FILL';
    this.setStatus(record, 'WAIT', 'No affordable visible shares strictly below $0.40; no fill was assumed.', {
        side: pending.side,
      });
      this.dirty = true;
      return;
    }
    const position = {
      id: `wick-${market.start}-${pending.side}-${state.entries + 1}`,
      strategyId: STRATEGY.id, timeframe: '5m',
      marketId: market.id, marketSlug: market.slug, title: market.title,
      tokenId: market.tokens[pending.side], side: pending.side,
      windowStart: market.start, windowEnd: market.end,
      ...plan, initialShares: plan.shares, initialCost: plan.cost,
      entryFees: plan.entryFees, fees: plan.entryFees, exitFees: 0,
      proceeds: 0, payout: 0, sales: [], feeRate: fees.rate, feeExponent: fees.exponent,
      openedAt: now, mark: null, status: 'OPEN',
      isReversal: pending.isReversal,
      entrySignalId: pending.signalId,
      entryReason: this.lastSignal?.reason || `${pending.side} wick reclaim.`,
      fillModel: 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH',
    };
    account.cash -= plan.cost + plan.entryFees;
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    state.entries += 1;
    state.lastEntryAt = now;
    state.status = 'ENTERED';
    state.initialSide = pending.side;
    state.reversalReadyAt = null;
    this.pendingEntry = null;
    this.dirty = true;
    this.setStatus(record, 'BOUGHT', `${pending.side} filled ${plan.shares.toFixed(2)} shares at an average $${plan.entryPrice.toFixed(4)}; fees $${plan.entryFees.toFixed(4)}.`, {
      side: pending.side, positionId: position.id, shares: plan.shares,
      entryPrice: plan.entryPrice, isReversal: pending.isReversal,
    });
    this.log(`${pending.side} wick entry: ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)} plus $${plan.entryFees.toFixed(4)} fees.`);
  }

  async settle(now) {
    const history = this.accounts['5m'].history;
    const before = new Set(history.map(position => position.id));
    await super.settle(now);
    if (await this.thresholdShadow.settle(now, this.data, this.now)) this.dirty = true;
    const newlyResolved = history.filter(position => !before.has(position.id)
      && position.strategyId === STRATEGY.id);
    for (const position of newlyResolved) {
      const state = this.windowTrades[String(position.windowStart)];
      if (state) state.status = 'RESOLVED';
      this.dirty = true;
    }
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = { '5m': { initialCapital: 1500, cash: 1500, positions: [], history: [], equityCurve: [] } };
    this.events = [];
    this.windowTrades = {};
    this.pendingEntry = null;
    this.thresholdShadow = new WickThresholdShadow({ now: this.now });
    this.historyResetRequestId = requestId;
    this.ledgerReset = {
      requestId, at: this.now(), fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id, initialCapital: 1500,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: previous?.history?.length || 0,
      archivedOpen: previous?.positions?.length || 0,
      previousCash: previous?.cash ?? null,
      reason: 'User requested to replace the previous strategy and reset its paper history.',
    };
    this.log('Archived the previous strategy ledger and started a fresh $1,500 wick-reclaim paper ledger.');
    this.dirty = true;
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || !saved.accounts?.['5m']) {
      throw new Error('Wrong paper ledger for the wick-reclaim strategy');
    }
    const account = saved.accounts['5m'];
    if (!Number.isFinite(account.cash) || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || account.positions.some(p => p.strategyId !== STRATEGY.id)
      || account.history.some(p => p.strategyId !== STRATEGY.id)) {
      throw new Error('Invalid or mixed wick-reclaim paper ledger');
    }
    this.accounts = saved.accounts;
    this.events = saved.events || [];
    this.windowTrades = saved.windowTrades || {};
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId || null;
    this.pendingEntry = null;
    this.thresholdShadow.restore(saved.thresholdShadow || null);
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = structuredClone({
      strategyId: STRATEGY.id, accounts: this.accounts, events: this.events,
      windowTrades: this.windowTrades, ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      thresholdShadow: this.thresholdShadow.serialize(),
      savedAt: this.now(),
    });
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try { await write; this.lastSavedAt = this.now(); this.persistenceError = null; }
    catch (error) { this.persistenceError = error.message; throw error; }
  }

  snapshot() {
    const now = this.now();
    const account = this.account('5m', now);
    const record = this.records['5m'];
    const market = record?.market;
    const currentWindow = market ? {
      start: market.start, end: market.end, title: market.title,
      secondsElapsed: Math.max(0, Math.floor((now - market.start) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((market.end - now) / 1000)),
      decision: record.decision || null,
      signal: record.wickSignal || null,
      trades: this.windowTrades[String(market.start)] || null,
      quotes: Object.fromEntries(SIDES.map(side => {
        const q = record.quotes[side];
        return [side, q ? { bestBid: q.bestBid, bestAsk: q.bestAsk,
          updatedAt: q.updatedAt, exchangeAt: q.exchangeAt, tokenId: q.tokenId } : null];
      })),
    } : null;
    return {
      now, mode: 'PAPER', strategy: STRATEGY, status: this.status,
      lastError: this.lastError, account, accounts: { '5m': account },
      markets: this.records, currentWindow,
      pendingEntry: this.pendingEntry,
      windowTrades: this.windowTrades, spot: this.spotFeed.snapshot(),
      thresholdComparison: this.thresholdShadow.snapshot(this.accounts['5m'], now),
      ledgerReset: this.ledgerReset, historyResetRequestId: this.historyResetRequestId,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError },
      events: this.events,
    };
  }
}

WickReclaimBot.STRATEGY = STRATEGY;
WickReclaimBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
WickReclaimBot.evaluate = evaluate;
WickReclaimBot.quote = quote;
module.exports = WickReclaimBot;
