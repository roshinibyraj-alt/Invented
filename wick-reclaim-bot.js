'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const { planPurchase } = require('./rotating-box-bot');
const BinanceTickFeed = require('./binance-tick-feed');
const { STRATEGY, WINDOW_MS, evaluate } = require('./wick-reclaim-strategy');
const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const RESET_REQUEST_ID = 'wick-opposite-side-fresh-paper-20261206-v1';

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
        capturedSignal: null,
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
    const signal = this.currentSignal(market, now);
    this.lastSignal = signal;
    record.wickSignal = signal;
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
    if (state.entries >= STRATEGY.maxEntriesPerWindow) {
      this.pendingEntry = null;
      this.setStatus(record, 'WAIT', 'One entry was already used this 5-minute window; no re-entry or reversal is allowed.', {
        side: state.capturedSignal?.entrySide || signal.side || null,
        signalSide: state.capturedSignal?.signalSide || signal.side || null,
      });
      return;
    }

    let captured = state.capturedSignal;
    if (captured && (captured.windowStart !== market.start
      || !SIDES.includes(captured.signalSide)
      || !SIDES.includes(captured.entrySide)
      || captured.entrySide === captured.signalSide)) {
      state.capturedSignal = null;
      this.pendingEntry = null;
      captured = null;
      this.dirty = true;
    }
    if (!captured && signal.ready && SIDES.includes(signal.side)) {
      captured = {
        windowStart: market.start,
        signalSide: signal.side,
        entrySide: signal.side === 'UP' ? 'DOWN' : 'UP',
        signalId: signal.signalId,
        signalReason: signal.reason,
        capturedAt: now,
        status: 'WAITING_FOR_PRICE',
      };
      state.capturedSignal = captured;
      this.dirty = true;
    }
    if (!captured) {
      this.setStatus(record, 'WAIT', signal.reason || 'Waiting for a measured BTC wick and snapback.', {
        signalSide: signal.side || null,
      });
      return;
    }

    const side = captured.entrySide;
    const pending = this.pendingEntry;
    const q = record.quotes[side];
    if (pending && (pending.windowStart !== market.start
      || pending.side !== side || pending.signalId !== captured.signalId)) {
      this.pendingEntry = null;
    }
    if (this.pendingEntry) {
      const active = this.pendingEntry;
      if (!this.freshQuote(record, market, side, now) || !q || q.updatedAt <= active.bookAt) {
        if (now - active.requestedAt <= 5000) {
          this.setStatus(record, 'PENDING', `Saved ${captured.signalSide} signal; waiting for a fresh post-latency ${side} book.`, {
            side, signalSide: captured.signalSide, dueAt: active.dueAt,
          });
          return;
        }
        this.pendingEntry = null;
        captured.status = 'WAITING_FOR_PRICE';
        state.status = 'WAITING';
        this.setStatus(record, 'WAIT', `No fresh post-latency ${side} book; saved signal retained while waiting below $0.50.`, {
          side, signalSide: captured.signalSide,
        });
        return;
      }
      if (now < active.dueAt) {
        this.setStatus(record, 'PENDING', `Saved ${captured.signalSide} signal; waiting 500 ms before entering ${side}.`, {
          side, signalSide: captured.signalSide, dueAt: active.dueAt,
        });
        return;
      }
      if (q.bestAsk == null || q.bestAsk >= STRATEGY.maxEntryAsk) {
        this.pendingEntry = null;
        captured.status = 'WAITING_FOR_PRICE';
        state.status = 'WAITING';
        this.dirty = true;
        this.setStatus(record, 'WAIT', `${side} ask is ${q.bestAsk == null ? 'unavailable' : `$${q.bestAsk.toFixed(3)}`}; saved ${captured.signalSide} signal remains pending until the ask is strictly below $0.50.`, {
          side, signalSide: captured.signalSide, bestAsk: q.bestAsk,
        });
        return;
      }
      this.executeEntry(record, market, state, active, q, now);
      return;
    }

    if (!this.freshQuote(record, market, side, now)) {
      captured.status = 'WAITING_FOR_BOOK';
      this.setStatus(record, 'WAIT', `Saved ${captured.signalSide} signal; waiting for a fresh ${side} book before checking the <$0.50 gate.`, {
        side, signalSide: captured.signalSide,
      });
      return;
    }
    if (q.bestAsk == null || q.bestAsk >= STRATEGY.maxEntryAsk) {
      captured.status = 'WAITING_FOR_PRICE';
      this.setStatus(record, 'WAIT', `${side} ask is ${q.bestAsk == null ? 'unavailable' : `$${q.bestAsk.toFixed(3)}`}; saved ${captured.signalSide} signal is waiting for an ask strictly below $0.50.`, {
        side, signalSide: captured.signalSide, bestAsk: q.bestAsk,
      });
      return;
    }
    this.pendingEntry = {
      windowStart: market.start, side, signalSide: captured.signalSide,
      requestedAt: now,
      dueAt: now + STRATEGY.submissionLatencyMs,
      bookAt: q.updatedAt, signalId: captured.signalId,
      signalReason: captured.signalReason,
      isReversal: false,
    };
    captured.status = 'ENTRY_PENDING';
    state.status = 'ENTRY_PENDING';
    this.dirty = true;
    this.setStatus(record, 'PENDING', `Saved ${captured.signalSide} signal; opposite ${side} ask is below $0.50, waiting 500 ms before entry.`, {
      side, signalSide: captured.signalSide, dueAt: this.pendingEntry.dueAt, isReversal: false,
    });
  }

  executeEntry(record, market, state, pending, q, now) {
    const account = this.accounts['5m'];
    const fees = validFeeSchedule(market);
    if (!fees) {
      this.pendingEntry = null;
      state.status = 'WAITING';
      if (state.capturedSignal) state.capturedSignal.status = 'WAITING_FOR_PRICE';
      this.setStatus(record, 'WAIT', 'Official Polymarket fee schedule unavailable; saved signal retained and no entry assumed.', {
        side: pending.side, signalSide: pending.signalSide,
      });
      return;
    }
    const plan = planPurchase({
      asks: (q.asks || []).filter(level => Number.isFinite(level.price) && level.price < STRATEGY.maxEntryAsk),
      cash: account.cash, threshold: STRATEGY.maxEntryAsk,
      baseShares: STRATEGY.baseShares, profitBudget: 0, fees,
    });
    if (!plan) {
      this.pendingEntry = null;
      state.status = 'WAITING';
      if (state.capturedSignal) state.capturedSignal.status = 'WAITING_FOR_PRICE';
      this.setStatus(record, 'WAIT', `No affordable visible ${pending.side} shares strictly below $0.50; saved signal retained for another eligible book.`, {
        side: pending.side, signalSide: pending.signalSide,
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
      signalSide: pending.signalSide,
      entryReason: `Opposite ${pending.signalSide} signal; entered ${pending.side} strictly below $0.50. ${pending.signalReason || ''}`.trim(),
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
    if (state.capturedSignal) {
      state.capturedSignal.status = 'ENTERED';
      state.capturedSignal.enteredAt = now;
    }
    this.pendingEntry = null;
    this.dirty = true;
    this.setStatus(record, 'BOUGHT', `${pending.side}, opposite the saved ${pending.signalSide} signal, filled ${plan.shares.toFixed(2)} shares at an average $${plan.entryPrice.toFixed(4)}; fees $${plan.entryFees.toFixed(4)}.`, {
      side: pending.side, signalSide: pending.signalSide, positionId: position.id, shares: plan.shares,
      entryPrice: plan.entryPrice, isReversal: pending.isReversal,
    });
    this.log(`${pending.side} opposite ${pending.signalSide} wick entry: ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)} plus $${plan.entryFees.toFixed(4)} fees.`);
  }

  async settle(now) {
    const history = this.accounts['5m'].history;
    const before = new Set(history.map(position => position.id));
    await super.settle(now);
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
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = structuredClone({
      strategyId: STRATEGY.id, accounts: this.accounts, events: this.events,
      windowTrades: this.windowTrades, ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId, savedAt: this.now(),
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
      capturedSignal: this.windowTrades[String(market.start)]?.capturedSignal || null,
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
