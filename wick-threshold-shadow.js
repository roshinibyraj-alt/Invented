'use strict';

const { evaluate, WINDOW_MS } = require('./wick-reclaim-strategy');
const { planPurchase } = require('./rotating-box-bot');

const PROFILE = Object.freeze({
  id: 'invented-btc5m-wick-threshold-shadow-v1',
  name: 'Looser wick thresholds · shadow only',
  thresholds: Object.freeze({ alignedWickR: 0.20, countertrendWickR: 0.25 }),
  baseShares: 100,
  maxEntryAsk: 0.40,
  submissionLatencyMs: 500,
  maxEntriesPerWindow: 1,
});

function validFeeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function sumPnl(trades) {
  return trades.reduce((sum, trade) => sum + (Number.isFinite(trade.pnl) ? trade.pnl : 0), 0);
}

function sumFees(trades) {
  return trades.reduce((sum, trade) => sum + (Number.isFinite(trade.fees)
    ? trade.fees
    : (Number(trade.entryFees) || 0) + (Number(trade.exitFees) || 0)), 0);
}

function drawdown(trades, startingCash) {
  let equity = startingCash;
  let peak = equity;
  let maxDrawdown = 0;
  const ordered = trades.slice().sort((a, b) => (a.closedAt || 0) - (b.closedAt || 0));
  for (const trade of ordered) {
    equity += Number.isFinite(trade.pnl) ? trade.pnl : 0;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  return { maxDrawdown, endingClosedEquity: equity };
}

function compactSignal(signal) {
  return {
    ready: !!signal?.ready,
    side: signal?.side || null,
    reason: signal?.reason || null,
    setup: signal?.setup || null,
  };
}

class WickThresholdShadow {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.state = null;
    this.lastSettlement = 0;
  }

  ensureState(baseAccount, now) {
    if (this.state) return false;
    const startingCash = Number.isFinite(baseAccount?.cash) ? baseAccount.cash : 1500;
    this.state = {
      version: 1,
      startedAt: now,
      startingCash,
      account: {
        initialCapital: startingCash,
        cash: startingCash,
        positions: [],
        history: [],
      },
      pendingEntry: null,
      windows: [],
      counters: {
        comparedWindows: 0,
        baselineSignalWindows: 0,
        shadowSignalWindows: 0,
        shadowOnlySignalWindows: 0,
      },
      currentWindow: null,
    };
    return true;
  }

  restore(saved) {
    if (!saved || saved.version !== 1 || !saved.account
      || !Number.isFinite(saved.account.cash)
      || !Array.isArray(saved.account.positions)
      || !Array.isArray(saved.account.history)) {
      this.state = null;
      return;
    }
    this.state = structuredClone(saved);
    // An unfilled virtual order is not a fill. Do not carry it across a process restart.
    const cancelledPending = !!this.state.pendingEntry;
    this.state.pendingEntry = null;
    if (cancelledPending) {
      const row = this.state.windows.find(item =>
        String(item.windowStart) === String(this.state.currentWindow?.windowStart));
      if (row && row.entries === 0) row.status = 'RESTART_CANCELLED';
      this.state.currentWindow = {
        ...(this.state.currentWindow || {}),
        status: 'RESTART_CANCELLED',
        reason: 'Unfilled shadow request cleared on restart; no active order or ledger was changed.',
      };
    }
  }

  serialize() {
    return this.state ? structuredClone(this.state) : null;
  }

  windowState(start) {
    const key = String(start);
    let row = this.state.windows.find(item => String(item.windowStart) === key);
    if (!row) {
      row = {
        windowStart: start,
        windowEnd: start + WINDOW_MS,
        baselineSignalSeen: false,
        shadowSignalSeen: false,
        finalized: false,
        entries: 0,
        priceGateBlocked: false,
        status: 'WAITING',
      };
      this.state.windows.push(row);
    }
    return row;
  }

  finalizeWindows(now) {
    let changed = false;
    for (const row of this.state.windows) {
      if (row.finalized || row.windowEnd > now) continue;
      row.finalized = true;
      this.state.counters.comparedWindows += 1;
      if (row.baselineSignalSeen) this.state.counters.baselineSignalWindows += 1;
      if (row.shadowSignalSeen) this.state.counters.shadowSignalWindows += 1;
      if (row.shadowSignalSeen && !row.baselineSignalSeen) {
        this.state.counters.shadowOnlySignalWindows += 1;
      }
      changed = true;
    }
    if (this.state.windows.length > 1000) this.state.windows.splice(0, this.state.windows.length - 1000);
    return changed;
  }

  freshQuote(record, market, side, now) {
    const quote = record?.quotes?.[side];
    return !!quote && quote.tokenId === market.tokens[side]
      && Number.isFinite(quote.bestAsk)
      && Number.isFinite(quote.updatedAt) && quote.updatedAt <= now
      && now - quote.updatedAt <= 3000
      && Number.isFinite(quote.exchangeAt) && quote.exchangeAt <= now + 1000
      && now - quote.exchangeAt <= 10_000;
  }

  consider({ spot, market, record, baselineSignal, baseAccount, now }) {
    const wasNew = this.ensureState(baseAccount, now);
    let changed = wasNew || this.finalizeWindows(now);
    if (!market || now < market.start || now >= market.end) {
      if (this.state.pendingEntry) {
        this.state.pendingEntry = null;
        changed = true;
      }
      return changed;
    }

    const shadowSignal = evaluate({
      spot, windowStart: market.start, now, thresholds: PROFILE.thresholds,
    });
    const row = this.windowState(market.start);
    if (baselineSignal?.ready && !row.baselineSignalSeen) {
      row.baselineSignalSeen = true;
      changed = true;
    }
    if (shadowSignal.ready && !row.shadowSignalSeen) {
      row.shadowSignalSeen = true;
      changed = true;
    }
    const pending = this.state.pendingEntry;
    let status = 'WAITING_FOR_SHADOW_SIGNAL';
    let reason = shadowSignal.reason || 'Waiting for the looser shadow wick threshold.';

    if (pending && pending.windowStart !== market.start) {
      this.state.pendingEntry = null;
      changed = true;
    }

    if (this.state.pendingEntry?.windowStart === market.start) {
      const activePending = this.state.pendingEntry;
      const quote = record?.quotes?.[activePending.side];
      if (!shadowSignal.ready || shadowSignal.side !== activePending.side) {
        this.state.pendingEntry = null;
        status = 'PENDING_CANCELLED';
        reason = 'Shadow wick setup faded during execution latency; active strategy was not affected.';
        row.status = status;
        changed = true;
      } else if (!this.freshQuote(record, market, activePending.side, now)
        || !quote || quote.updatedAt <= activePending.bookAt) {
        if (now - activePending.requestedAt <= 5000) {
          status = 'PENDING_BOOK';
          reason = 'Waiting for a fresh post-latency book for the shadow simulation.';
        } else {
          this.state.pendingEntry = null;
          status = 'NO_FRESH_BOOK';
          reason = 'No fresh post-latency book; the shadow simulation assumes no fill.';
          row.status = status;
          changed = true;
        }
      } else if (now < activePending.dueAt) {
        status = 'PENDING_LATENCY';
        reason = 'Shadow setup is valid; waiting for the same 500 ms submission latency.';
      } else if (quote.bestAsk >= PROFILE.maxEntryAsk) {
        this.state.pendingEntry = null;
        row.priceGateBlocked = true;
        row.status = 'PRICE_GATE_BLOCKED';
        status = row.status;
        reason = 'Shadow ask reached $0.40; the strict below-$0.40 gate blocks this fill.';
        changed = true;
      } else {
        changed = this.executeEntry(row, activePending, quote, market, shadowSignal, now) || changed;
        status = row.status;
        reason = row.reason || 'Shadow-only virtual fill recorded.';
      }
    } else if (row.entries >= PROFILE.maxEntriesPerWindow) {
      status = 'WINDOW_USED';
      reason = 'One shadow entry was already used in this window.';
    } else if (!shadowSignal.ready) {
      status = 'WAITING_FOR_SHADOW_SIGNAL';
      reason = shadowSignal.reason || reason;
    } else if (!this.freshQuote(record, market, shadowSignal.side, now)) {
      status = 'WAITING_FOR_BOOK';
      reason = `Shadow ${shadowSignal.side} signal is valid; waiting for a fresh matching Polymarket book.`;
    } else {
      const quote = record.quotes[shadowSignal.side];
      if (quote.bestAsk >= PROFILE.maxEntryAsk) {
        row.priceGateBlocked = true;
        row.status = 'PRICE_GATE_BLOCKED';
        status = row.status;
        reason = `Shadow ${shadowSignal.side} ask is not strictly below $0.40.`;
        changed = true;
      } else {
        this.state.pendingEntry = {
          windowStart: market.start,
          side: shadowSignal.side,
          requestedAt: now,
          dueAt: now + PROFILE.submissionLatencyMs,
          bookAt: quote.updatedAt,
          signalId: shadowSignal.signalId,
        };
        row.status = 'ENTRY_PENDING';
        status = row.status;
        reason = 'Shadow-only candidate; awaiting a post-latency book. No active order was changed.';
        changed = true;
      }
    }

    row.status = row.status === 'ENTRY_PENDING' && status.startsWith('PENDING')
      ? row.status : status;
    this.state.currentWindow = {
      windowStart: market.start,
      baselineSignal: compactSignal(baselineSignal),
      shadowSignal: compactSignal(shadowSignal),
      status,
      reason,
      additionalCandidateNow: !!shadowSignal.ready && !baselineSignal?.ready,
      priceGateBlocked: row.priceGateBlocked,
    };
    return changed;
  }

  executeEntry(row, pending, quote, market, signal, now) {
    const fees = validFeeSchedule(market);
    if (!fees) {
      this.state.pendingEntry = null;
      row.status = 'NO_FEE_SCHEDULE';
      row.reason = 'Official fee schedule unavailable; no shadow fill was assumed.';
      return true;
    }
    const plan = planPurchase({
      asks: (quote.asks || []).filter(level => Number.isFinite(level.price)
        && level.price < PROFILE.maxEntryAsk),
      cash: this.state.account.cash,
      threshold: PROFILE.maxEntryAsk,
      baseShares: PROFILE.baseShares,
      profitBudget: 0,
      fees,
    });
    this.state.pendingEntry = null;
    if (!plan) {
      row.status = 'NO_VISIBLE_FILL';
      row.reason = 'No affordable visible shares below $0.40; no shadow fill was assumed.';
      return true;
    }
    const position = {
      id: `shadow-${market.start}-${pending.side}-${row.entries + 1}`,
      strategyId: PROFILE.id,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[pending.side],
      side: pending.side,
      windowStart: market.start,
      windowEnd: market.end,
      ...plan,
      initialShares: plan.shares,
      initialCost: plan.cost,
      entryFees: plan.entryFees,
      fees: plan.entryFees,
      exitFees: 0,
      proceeds: 0,
      payout: 0,
      sales: [],
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      openedAt: now,
      mark: null,
      status: 'OPEN',
      isReversal: false,
      entrySignalId: signal.signalId,
      entryReason: signal.reason,
      fillModel: 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH_SHADOW',
    };
    this.state.account.cash -= plan.cost + plan.entryFees;
    this.state.account.positions.unshift(position);
    row.entries += 1;
    row.status = 'FILLED';
    row.reason = `${plan.shares.toFixed(2)} virtual shares at $${plan.entryPrice.toFixed(4)} plus $${plan.entryFees.toFixed(4)} fees.`;
    return true;
  }

  async settle(now, marketData, clock = this.now) {
    if (!this.state || now - this.lastSettlement < 10_000) return false;
    this.lastSettlement = now;
    let changed = false;
    for (const position of [...this.state.account.positions]) {
      if (now < position.windowEnd) continue;
      position.status = 'AWAITING_RESOLUTION';
      position.mark = null;
      try {
        const market = await marketData.getMarket(position.marketId);
        if (String(market?.id) !== String(position.marketId)) {
          throw new Error('Shadow resolution market mismatch');
        }
        const winner = marketData.resolvedWinner(market);
        if (!winner) continue;
        const payout = winner === position.side ? position.shares : 0;
        position.closedAt = clock();
        position.exitPrice = winner === position.side ? 1 : 0;
        position.settlementPrice = position.exitPrice;
        position.winner = winner;
        position.payout = payout;
        position.pnl = payout - position.cost - position.entryFees;
        position.status = 'RESOLVED';
        position.shares = position.initialShares;
        this.state.account.cash += payout;
        this.state.account.positions = this.state.account.positions.filter(item => item.id !== position.id);
        this.state.account.history.unshift(position);
        const row = this.state.windows.find(item => item.windowStart === position.windowStart);
        if (row) row.status = 'RESOLVED';
        changed = true;
      } catch (error) {
        this.state.currentWindow = {
          ...(this.state.currentWindow || {}),
          resolutionError: error.message,
        };
      }
    }
    return changed;
  }

  snapshot(baseAccount, now) {
    if (!this.state) {
      return {
        mode: 'SHADOW_ONLY',
        startedAt: null,
        profile: PROFILE,
        status: 'Starts on the first live evaluation; current strategy and ledger are untouched.',
        currentWindow: null,
      };
    }
    const state = this.state;
    const baselineTrades = (baseAccount?.history || [])
      .filter(trade => Number(trade.openedAt) >= state.startedAt);
    const baselineDrawdown = drawdown(baselineTrades, state.startingCash);
    const baselinePnl = sumPnl(baselineTrades);
    const shadowTrades = state.account.history;
    const shadowDrawdown = drawdown(shadowTrades, state.account.initialCapital);
    const shadowPnl = sumPnl(shadowTrades);
    const rate = trades => trades.length ? trades.filter(trade => trade.pnl > 0).length / trades.length : null;
    return {
      mode: 'SHADOW_ONLY',
      startedAt: state.startedAt,
      profile: PROFILE,
      status: 'Diagnostic comparison only; the active strategy alone controls paper entries and exits.',
      counters: { ...state.counters },
      currentWindow: state.currentWindow,
      baseline: {
        label: 'Active wick thresholds',
        startingCash: state.startingCash,
        closedTrades: baselineTrades.length,
        openTrades: (baseAccount?.positions || [])
          .filter(trade => Number(trade.openedAt) >= state.startedAt).length,
        realizedPnl: baselinePnl,
        closedEquity: state.startingCash + baselinePnl,
        fees: sumFees(baselineTrades),
        winRate: rate(baselineTrades),
        maxClosedDrawdown: baselineDrawdown.maxDrawdown,
      },
      shadow: {
        label: 'Looser wick thresholds',
        startingCash: state.account.initialCapital,
        closedTrades: shadowTrades.length,
        openTrades: state.account.positions.length,
        realizedPnl: shadowPnl,
        closedEquity: shadowDrawdown.endingClosedEquity,
        cash: state.account.cash,
        fees: sumFees(shadowTrades),
        winRate: rate(shadowTrades),
        maxClosedDrawdown: shadowDrawdown.maxDrawdown,
        positions: state.account.positions.slice(0, 20),
        history: shadowTrades.slice(0, 100),
      },
      evaluatedAt: now,
    };
  }
}

module.exports = { PROFILE, WickThresholdShadow };
