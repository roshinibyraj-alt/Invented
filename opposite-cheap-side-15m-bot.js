'use strict';

const { CalibratedBot } = require('./calibrated-bot');

const TIMEFRAME = '15m';
const WINDOW_DURATION_MS = 15 * 60_000;
const STARTING_CAPITAL = 10_000;
const ENTRY_DELAY_MS = 9 * 60_000;
const ENTRY_INTERVAL_MS = 45_000;
const ENTRY_MIN_ASK = 0.20;
const ENTRY_MAX_ASK = 0.40;
const BASE_SHARES_PER_ENTRY = 300;
const WIN_SHARES_PER_ENTRY = 600;
const MAX_FILLED_ENTRIES_PER_WINDOW = 3;
const MAX_QUOTE_AGE_MS = 3_000;
const FALLBACK_TAKER_FEE_RATE = 0.05;
const EPS = 1e-8;
const SIDES = Object.freeze(['UP', 'DOWN']);
const ENTRY_SLOTS_PER_WINDOW = (WINDOW_DURATION_MS - ENTRY_DELAY_MS) / ENTRY_INTERVAL_MS;
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  'invented-btc15m-independent-dip-recovery-stop-050-paper-v1',
  'invented-btc15m-opposite-cheap-side-45s-paper-v1',
]);
const PREVIOUS_RESET_REQUEST_ID = 'invented-btc15m-opposite-cheap-side-15m-reset-20270101-v1';
const RESET_REQUEST_ID = 'invented-btc15m-shadow-loss-300-600-reset-20270102-v1';

const STRATEGY = Object.freeze({
  id: 'invented-btc15m-shadow-loss-300-600-paper-v1',
  name: 'BTC 15m · shadow-loss 300/600',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze([TIMEFRAME]),
  windowDurationMs: WINDOW_DURATION_MS,
  startingCapital: STARTING_CAPITAL,
  signalSource: 'Polymarket CLOB UP/DOWN best asks',
  orderType: 'PAPER_TAKER_MARKET',
  entryDelaySeconds: ENTRY_DELAY_MS / 1000,
  entryIntervalSeconds: ENTRY_INTERVAL_MS / 1000,
  entrySlotsPerWindow: ENTRY_SLOTS_PER_WINDOW,
  entryMinAsk: ENTRY_MIN_ASK,
  entryMaxAsk: ENTRY_MAX_ASK,
  sharesPerEntry: BASE_SHARES_PER_ENTRY,
  baseSharesPerEntry: BASE_SHARES_PER_ENTRY,
  winningSharesPerEntry: WIN_SHARES_PER_ENTRY,
  activationRule: 'Start in shadow mode with 300-share simulated entries. A net losing shadow window activates the next window at 300 shares. The first consecutive active win advances the next active window to 600 shares. A flat active window breaks the win streak but keeps the current active size. A second consecutive active win returns the next window to shadow mode. Any active loss also returns to shadow and resets the next activation to 300 shares.',
  maxFilledEntriesPerWindow: MAX_FILLED_ENTRIES_PER_WINDOW,
  entryBehavior: 'Starting at 9:00 elapsed, open an opposite-side buy signal block every 45 seconds through 14:15.',
  entryRule: 'During each 45-second block, compare fresh UP and DOWN best asks. If the cheaper ask is strictly above $0.20 and below $0.40, immediately buy the opposite side. Shadow entries simulate 300 shares. Active entries start at 300 shares; the first consecutive active win advances the next active window to 600 shares, and a second consecutive active win returns the next window to shadow. A flat active window breaks the win streak but keeps the current active size. Any active loss also returns to shadow and resets the next activation to 300 shares. Allow at most three filled entries per 15-minute window; missed signals do not count, and a partial fill counts once.',
  execution: 'Paper market buys consume visible asks and charge estimated taker fees. The opposite-side ask is not restricted to the signal band. Thin depth or limited cash may cause a partial fill.',
  exitRule: 'No take-profit or stop-loss. Hold all filled shares to official market resolution; a winning share pays $1 and a losing share pays $0.',
  paperOnly: true,
  warning: 'Paper simulation only. A marketable buy can fill above the best ask when it consumes deeper asks; resolution is not guaranteed to be profitable.',
});

const round = (value, places = 6) => {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
};

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function emptyActivationState() {
  return {
    mode: 'SHADOW',
    activeSharesPerEntry: BASE_SHARES_PER_ENTRY,
    consecutiveActiveWins: 0,
    modeSinceAt: null,
    modeReason: 'Waiting for a losing shadow window.',
    lastWindowMode: null,
    lastWindowStart: null,
    lastWindowPnl: null,
    lastTransitionAt: null,
    lastTransitionReason: 'Started in shadow mode.',
  };
}

function feeScheduleFor(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate ?? market?.takerFeeRate);
  const exponent = Number(market?.feeSchedule?.exponent ?? 1);
  return {
    rate: Number.isFinite(rate) && rate >= 0 ? rate : FALLBACK_TAKER_FEE_RATE,
    exponent: Number.isFinite(exponent) && exponent >= 0 ? exponent : 1,
  };
}

function planMarketBuy(quote, market, cash, requestedShares = BASE_SHARES_PER_ENTRY) {
  if (!quote || !Array.isArray(quote.asks) || quote.bestAsk == null) return null;
  const targetShares = Number(requestedShares);
  if (!(targetShares > 0) || !Number.isFinite(targetShares)) return null;
  const schedule = feeScheduleFor(market);
  let remaining = targetShares;
  let cost = 0;
  let fees = 0;
  const fills = [];
  const asks = [...quote.asks].sort((left, right) => Number(left.price) - Number(right.price));

  for (const level of asks) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!(price > 0 && price < 1) || !(depth > 0)) continue;
    const feePerShare = schedule.rate * Math.pow(price * (1 - price), schedule.exponent);
    const availableCash = Math.max(0, Number(cash) - cost - fees);
    const shares = Math.min(remaining, depth, availableCash / (price + feePerShare));
    if (!(shares > EPS)) break;
    const fee = round(shares * feePerShare, 5);
    fills.push({ price, shares: round(shares), fee });
    cost += shares * price;
    fees += fee;
    remaining -= shares;
    if (remaining <= EPS) break;
  }

  const shares = targetShares - remaining;
  const totalCost = cost + fees;
  if (!(shares > EPS) || totalCost > Number(cash) + EPS) return null;
  return {
    shares: round(shares),
    requestedShares: targetShares,
    cost: round(cost),
    fees: round(fees, 5),
    totalCost: round(totalCost),
    entryPrice: round(cost / shares),
    unfilledShares: round(remaining),
    fills,
    feeRate: schedule.rate,
    feeExponent: schedule.exponent,
  };
}

function freshQuote(record, market, side, now) {
  const quote = record?.quotes?.[side];
  return Boolean(quote
    && String(quote.tokenId) === String(market?.tokens?.[side])
    && Array.isArray(quote.asks)
    && quote.bestAsk != null
    && Number.isFinite(Number(quote.bestAsk))
    && quote.updatedAt <= now && now - quote.updatedAt <= MAX_QUOTE_AGE_MS
    && quote.exchangeAt <= now && now - quote.exchangeAt <= MAX_QUOTE_AGE_MS);
}

class OppositeCheapSide15mBot extends CalibratedBot {
  constructor(options = {}) {
    super({ ...options, timeframes: [TIMEFRAME] });
    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.useClobQuoteStream = true;
    this.windowSchedules = {};
    this.activationState = emptyActivationState();
    this.shadowPositions = [];
    this.shadowHistory = [];
    this.lastShadowSettlement = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID || !saved.accounts) {
      throw new Error('Wrong 15-minute opposite-cheap-side paper ledger.');
    }
    const account = saved.accounts[TIMEFRAME];
    if (!account || !Number.isFinite(Number(account.cash))
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !saved.activationState
      || !['SHADOW', 'ACTIVE'].includes(saved.activationState.mode)
      || ![BASE_SHARES_PER_ENTRY, WIN_SHARES_PER_ENTRY]
        .includes(Number(saved.activationState.activeSharesPerEntry))
      || !Array.isArray(saved.shadowPositions) || !Array.isArray(saved.shadowHistory)) {
      throw new Error('Invalid 15-minute opposite-cheap-side paper account.');
    }
    this.accounts = {
      [TIMEFRAME]: {
        initialCapital: Number(account.initialCapital) || STARTING_CAPITAL,
        cash: Number(account.cash),
        positions: account.positions,
        history: account.history,
        equityCurve: Array.isArray(account.equityCurve) ? account.equityCurve : [],
      },
    };
    this.events = Array.isArray(saved.events) ? structuredClone(saved.events) : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? structuredClone(saved.windowSchedules) : {};
    this.activationState = structuredClone(saved.activationState);
    if (!Number.isInteger(this.activationState.consecutiveActiveWins)
      || this.activationState.consecutiveActiveWins < 0) {
      this.activationState.consecutiveActiveWins = this.completedActiveWinStreak();
    }
    this.shadowPositions = structuredClone(saved.shadowPositions);
    this.shadowHistory = structuredClone(saved.shadowHistory);
    this.lastShadowSettlement = 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
    this.reconcileCompletedActiveWinStreak();
  }

  archiveAndResetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const oldAccounts = savedLedger?.accounts || savedLedger?.snapshot?.accounts || {};
    const oldAccount = oldAccounts[TIMEFRAME]
      || Object.values(oldAccounts).find(account => Array.isArray(account?.history)
        || Array.isArray(account?.positions))
      || {};
    const oldHistory = Array.isArray(oldAccount.history) ? oldAccount.history : [];
    const oldPositions = Array.isArray(oldAccount.positions) ? oldAccount.positions : [];
    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.activationState = emptyActivationState();
    this.shadowPositions = [];
    this.shadowHistory = [];
    this.lastShadowSettlement = 0;
    this.ledgerReset = {
      requestId,
      at: Number(this.now()),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      permanentlyCleared: false,
      archivedClosed: oldHistory.length,
      archivedOpen: oldPositions.length,
      archiveFile: archiveFile || null,
      reason: 'Archived the previous strategy history and started a new $10,000 paper account.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${oldHistory.length} closed trades and ${oldPositions.length} open positions; reset to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      accounts: this.accounts,
      events: this.events,
      windowSchedules: this.windowSchedules,
      activationState: this.activationState,
      shadowPositions: this.shadowPositions,
      shadowHistory: this.shadowHistory,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      savedAt: Number(this.now()),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.lastSavedAt = Number(this.now());
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = String(error?.message || error).slice(0, 180);
      throw error;
    }
  }

  async settle(now) {
    await super.settle(now);
    if (now - this.lastShadowSettlement >= 10_000) {
      this.lastShadowSettlement = now;
      for (const position of [...this.shadowPositions]) {
        if (now < Number(position.windowEnd)) continue;
        position.status = 'AWAITING_RESOLUTION';
        try {
          const market = await this.data.getMarket(position.marketId);
          if (String(market.id) !== String(position.marketId)) {
            throw new Error('Shadow resolution market mismatch');
          }
          const winner = this.data.resolvedWinner(market);
          if (!winner) continue;
          const payout = winner === position.side ? Number(position.shares) : 0;
          position.closedAt = Number(this.now());
          position.winner = winner;
          position.payout = payout;
          position.pnl = payout - Number(position.totalCost);
          position.status = 'SHADOW_RESOLVED';
          this.shadowPositions = this.shadowPositions.filter(item => item.id !== position.id);
          this.shadowHistory.unshift(position);
          this.shadowHistory = this.shadowHistory.slice(0, 2000);
          this.dirty = true;
          this.log(`15m shadow ${position.side} resolved ${winner}: ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} after fees.`);
        } catch (error) {
          this.lastError = `Shadow resolution: ${error.message}`;
        }
      }
    }
    this.applyCompletedWindowOutcomes();
  }

  applyCompletedWindowOutcomes() {
    const accountHistory = this.accounts[TIMEFRAME].history;
    const schedules = Object.values(this.windowSchedules)
      .sort((left, right) => Number(left.windowStart) - Number(right.windowStart));
    for (const schedule of schedules) {
      const entries = Array.isArray(schedule.entries) ? schedule.entries : [];
      if (!schedule.executionMode || schedule.outcomeApplied || !entries.length) continue;
      const source = schedule.executionMode === 'SHADOW' ? this.shadowHistory : accountHistory;
      const byId = new Map(source.map(position => [position.id, position]));
      const resolved = entries.map(entry => byId.get(entry.positionId)).filter(Boolean);
      if (resolved.length < Number(schedule.entriesOpened || entries.length)) continue;
      const pnl = round(resolved.reduce((total, position) => total + Number(position.pnl || 0), 0), 2);
      schedule.outcomeApplied = true;
      schedule.outcomePnl = pnl;
      this.applyWindowOutcome(
        schedule.executionMode,
        Number(schedule.windowStart),
        pnl,
        Number(schedule.sharesPerEntry) || BASE_SHARES_PER_ENTRY,
      );
      this.dirty = true;
    }
  }

  completedActiveWinStreak() {
    const outcomes = Object.values(this.windowSchedules)
      .filter((schedule) => schedule.outcomeApplied && schedule.executionMode)
      .sort((left, right) => Number(right.windowStart) - Number(left.windowStart));
    let wins = 0;
    for (const schedule of outcomes) {
      if (schedule.executionMode !== 'ACTIVE' || Number(schedule.outcomePnl) <= EPS) break;
      wins += 1;
    }
    return wins;
  }

  reconcileCompletedActiveWinStreak() {
    const state = this.activationState;
    if (state.mode !== 'ACTIVE'
      || state.lastWindowMode !== 'ACTIVE'
      || Number(state.lastWindowPnl) <= EPS
      || state.consecutiveActiveWins < 2) return false;

    this.returnToShadowAfterTwoWins(Number(state.lastWindowPnl), Number(this.now()), true);
    return true;
  }

  returnToShadowAfterTwoWins(pnl, now, recovered = false) {
    const state = this.activationState;
    state.mode = 'SHADOW';
    state.activeSharesPerEntry = BASE_SHARES_PER_ENTRY;
    state.consecutiveActiveWins = 0;
    state.modeSinceAt = now;
    state.lastTransitionAt = now;
    state.lastTransitionReason = `Two consecutive active windows won; the latest won $${pnl.toFixed(2)}. Returned to shadow mode.`;
    state.modeReason = 'Two consecutive active windows won; the next window is shadow.';
    this.log(recovered
      ? `Recovered the two-win transition: the latest active window won $${pnl.toFixed(2)}; returning to shadow mode.`
      : `15m second consecutive active win at $${pnl.toFixed(2)}; returning to shadow mode.`);
  }

  applyWindowOutcome(mode, windowStart, pnl, sharesPerEntry = null) {
    const state = this.activationState;
    const loss = pnl < -EPS;
    const win = pnl > EPS;
    const windowShares = Number(sharesPerEntry)
      || Number(state.activeSharesPerEntry)
      || BASE_SHARES_PER_ENTRY;
    state.lastWindowMode = mode;
    state.lastWindowStart = windowStart;
    state.lastWindowPnl = round(pnl, 2);

    if (mode === 'SHADOW') {
      state.consecutiveActiveWins = 0;
      if (loss) {
        state.mode = 'ACTIVE';
        state.activeSharesPerEntry = BASE_SHARES_PER_ENTRY;
        state.modeSinceAt = Number(this.now());
        state.lastTransitionAt = Number(this.now());
        state.lastTransitionReason = `Shadow window lost $${Math.abs(pnl).toFixed(2)}; trading starts next window at 300 shares.`;
        state.modeReason = 'Shadow loss detected; next eligible window starts active at 300 shares.';
        this.log(`15m shadow window lost $${Math.abs(pnl).toFixed(2)}; activating the next window at 300 shares.`);
      } else {
        state.mode = 'SHADOW';
        state.modeReason = `Shadow window ${win ? 'won' : 'finished flat'}; continue waiting for a losing window.`;
        this.log(`15m shadow window ${win ? 'won' : 'finished flat'} at ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}; remain in shadow mode.`);
      }
      return;
    }

    if (loss) {
      state.mode = 'SHADOW';
      state.activeSharesPerEntry = BASE_SHARES_PER_ENTRY;
      state.consecutiveActiveWins = 0;
      state.modeSinceAt = Number(this.now());
      state.lastTransitionAt = Number(this.now());
      state.lastTransitionReason = `Active window lost $${Math.abs(pnl).toFixed(2)}; returned to shadow mode.`;
      state.modeReason = 'Active loss detected; waiting for a losing shadow window.';
      this.log(`15m active window lost $${Math.abs(pnl).toFixed(2)}; returning to shadow mode and resetting to 300 shares.`);
    } else if (win) {
      state.consecutiveActiveWins += 1;
      if (state.consecutiveActiveWins >= 2) {
        this.returnToShadowAfterTwoWins(pnl, Number(this.now()));
      } else {
        state.mode = 'ACTIVE';
        state.activeSharesPerEntry = WIN_SHARES_PER_ENTRY;
        state.modeReason = `Active window won $${pnl.toFixed(2)}; first of two consecutive wins. Next active window uses 600 shares.`;
        this.log(`15m first consecutive active win at $${pnl.toFixed(2)}; next active window uses 600 shares.`);
      }
    } else {
      state.mode = 'ACTIVE';
      state.activeSharesPerEntry = windowShares;
      state.consecutiveActiveWins = 0;
      state.modeReason = 'Active window finished flat; win streak reset and current share size remains active.';
      this.log('15m active window finished flat; keeping the current share size and remaining active.');
    }
  }

  entrySlotAt(now, market) {
    const elapsed = now - Number(market.start);
    if (elapsed < ENTRY_DELAY_MS || elapsed >= WINDOW_DURATION_MS) return null;
    const index = Math.floor((elapsed - ENTRY_DELAY_MS) / ENTRY_INTERVAL_MS);
    if (index < 0 || index >= ENTRY_SLOTS_PER_WINDOW) return null;
    const startsAt = Number(market.start) + ENTRY_DELAY_MS + index * ENTRY_INTERVAL_MS;
    return { index, startsAt, expiresAt: startsAt + ENTRY_INTERVAL_MS };
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      const account = this.accounts[TIMEFRAME];
      const entries = [...account.positions, ...account.history,
        ...this.shadowPositions, ...this.shadowHistory]
        .filter(position => Number(position.windowStart) === Number(market.start));
      const unique = [...new Map(entries.map(position => [position.id, position])).values()]
        .sort((left, right) => Number(left.openedAt || 0) - Number(right.openedAt || 0));
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        executionMode: unique[0]?.paperMode || null,
        sharesPerEntry: unique[0]?.requestedShares || null,
        outcomeApplied: false,
        outcomePnl: null,
        entriesOpened: unique.length,
        entries: unique.map((position, index) => ({
          positionId: position.id,
          mode: position.paperMode || 'ACTIVE',
          side: position.side,
          signalSide: position.signalSide,
          signalAsk: position.signalAsk,
          shares: position.initialShares ?? position.shares,
          requestedShares: position.requestedShares ?? position.initialShares ?? position.shares,
          slotIndex: Number.isInteger(position.triggerSlotIndex)
            ? position.triggerSlotIndex : index,
          openedAt: position.openedAt,
        })),
        lastEntrySlotIndex: Math.max(-1, ...unique.map(position => Number(position.triggerSlotIndex ?? -1))),
        activeEntrySlotIndex: null,
        activeEntrySlotStatus: null,
        activeEntrySlotReason: null,
        lastDecision: null,
      };
      const keys = Object.keys(this.windowSchedules).sort((left, right) => Number(right) - Number(left));
      for (const oldKey of keys.slice(600)) delete this.windowSchedules[oldKey];
      this.dirty = true;
    }
    const schedule = this.windowSchedules[key];
    schedule.entries = Array.isArray(schedule.entries) ? schedule.entries : [];
    schedule.entriesOpened = Math.max(
      Number(schedule.entriesOpened) || 0,
      schedule.entries.length,
    );
    schedule.lastEntrySlotIndex = Number.isInteger(schedule.lastEntrySlotIndex)
      ? schedule.lastEntrySlotIndex : -1;
    return schedule;
  }

  filledEntryCount(schedule) {
    const savedEntries = Array.isArray(schedule?.entries) ? schedule.entries.length : 0;
    return Math.max(0, Number(schedule?.entriesOpened) || 0, savedEntries);
  }

  consumeAskDepth(side, fills, now) {
    const record = this.records[TIMEFRAME];
    const quote = record.quotes[side];
    const book = this.clobOrderBooks[side];
    for (const fill of fills) {
      let remaining = Number(fill.shares);
      for (const level of quote?.asks || []) {
        if (remaining <= EPS) break;
        if (Math.abs(Number(level.price) - Number(fill.price)) > EPS) continue;
        const consumed = Math.min(remaining, Number(level.size));
        level.size = Math.max(0, Number(level.size) - consumed);
        remaining -= consumed;
      }
      if (book) {
        remaining = Number(fill.shares);
        for (const level of book.asks || []) {
          if (remaining <= EPS) break;
          if (Math.abs(Number(level.price) - Number(fill.price)) > EPS) continue;
          const consumed = Math.min(remaining, Number(level.size));
          level.size = String(Math.max(0, Number(level.size) - consumed));
          remaining -= consumed;
        }
      }
    }
    if (quote) {
      quote.asks = quote.asks.filter(level => Number(level.size) > EPS);
      quote.bestAsk = quote.asks[0]?.price ?? null;
      quote.updatedAt = now;
      if (book) {
        book.asks = quote.asks.map(level => ({ price: String(level.price), size: String(level.size) }));
      }
      this.clobLivePriceHints[side] = {
        bestBid: quote.bestBid,
        bestAsk: quote.bestAsk,
        updatedAt: now,
        exchangeAt: quote.exchangeAt,
      };
    }
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== TIMEFRAME || !record || !market) return;
    const schedule = this.scheduleFor(market);
    if (now < Number(market.start) || now >= Number(market.end)) {
      record.status = now < Number(market.start)
        ? 'Waiting for the 15-minute window to open'
        : 'Window ended; filled shares await official resolution';
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      record.status = 'Market is not accepting orders';
      return;
    }

    const entryCount = this.filledEntryCount(schedule);
    if (entryCount >= MAX_FILLED_ENTRIES_PER_WINDOW) {
      record.status = schedule.executionMode === 'SHADOW'
        ? 'Three shadow entries recorded this window; waiting for official resolution'
        : 'Three-trade cap reached; filled shares wait for official resolution';
      return;
    }

    const slot = this.entrySlotAt(now, market);
    if (!slot) {
      record.status = now < Number(market.start) + ENTRY_DELAY_MS
        ? `First signal block opens in ${Math.ceil((Number(market.start) + ENTRY_DELAY_MS - now) / 1000)}s`
        : 'No more signal blocks before resolution';
      return;
    }

    if (Number.isInteger(schedule.activeEntrySlotIndex)
      && schedule.activeEntrySlotIndex < slot.index) {
      if (schedule.activeEntrySlotStatus === 'WAITING') {
        this.log(`15m signal block ${schedule.activeEntrySlotIndex + 1} expired without a fill.`);
      }
      schedule.lastEntrySlotIndex = Math.max(schedule.lastEntrySlotIndex, schedule.activeEntrySlotIndex);
      schedule.activeEntrySlotIndex = null;
      schedule.activeEntrySlotStatus = null;
      schedule.activeEntrySlotReason = null;
      this.dirty = true;
    }

    if (schedule.activeEntrySlotIndex == null) {
      if (slot.index <= schedule.lastEntrySlotIndex) {
        record.status = 'This signal block was already processed';
        return;
      }
      schedule.activeEntrySlotIndex = slot.index;
      schedule.activeEntrySlotStatus = 'WAITING';
      schedule.activeEntrySlotReason = null;
      schedule.lastDecision = null;
      this.dirty = true;
    }
    if (schedule.activeEntrySlotIndex !== slot.index
      || schedule.activeEntrySlotStatus !== 'WAITING') return;

    const upFresh = freshQuote(record, market, 'UP', now);
    const downFresh = freshQuote(record, market, 'DOWN', now);
    if (!upFresh || !downFresh) {
      record.status = 'Waiting for fresh UP and DOWN order books during this signal block';
      return;
    }
    const upAsk = Number(record.quotes.UP.bestAsk);
    const downAsk = Number(record.quotes.DOWN.bestAsk);
    if (Math.abs(upAsk - downAsk) <= EPS) {
      record.status = 'UP and DOWN asks are tied; waiting for a fresh quote in this block';
      return;
    }
    const signalSide = upAsk < downAsk ? 'UP' : 'DOWN';
    const signalAsk = signalSide === 'UP' ? upAsk : downAsk;
    if (!(signalAsk > ENTRY_MIN_ASK && signalAsk < ENTRY_MAX_ASK)) {
      record.status = `Cheaper ask $${signalAsk.toFixed(3)} is outside the strict $0.20–$0.40 band`;
      return;
    }

    const side = signalSide === 'UP' ? 'DOWN' : 'UP';
    const executionQuote = record.quotes[side];
    const executionMode = schedule.executionMode || this.activationState.mode;
    const sharesPerEntry = Number(schedule.sharesPerEntry)
      || (executionMode === 'ACTIVE'
        ? Number(this.activationState.activeSharesPerEntry)
        : BASE_SHARES_PER_ENTRY);
    const account = this.accounts[TIMEFRAME];
    const availableCash = executionMode === 'SHADOW' ? Number.MAX_SAFE_INTEGER : account.cash;
    const plan = planMarketBuy(executionQuote, market, availableCash, sharesPerEntry);
    if (!plan) {
      record.status = `No visible ${side} ask depth or paper cash available for a buy`;
      return;
    }

    const entryNumberInWindow = entryCount + 1;
    const idPrefix = executionMode === 'SHADOW' ? 'opposite15m-shadow' : 'opposite15m-active';
    const id = `${idPrefix}-${market.start}-${slot.index}-${side}`;
    const position = {
      id,
      strategyId: STRATEGY.id,
      paperMode: executionMode,
      timeframe: TIMEFRAME,
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      signalSide,
      entrySide: side,
      entryNumberInWindow,
      triggerSlotIndex: slot.index,
      signalSlotStartedAt: slot.startsAt,
      signalSlotExpiresAt: slot.expiresAt,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      status: 'OPEN',
      requestedShares: plan.requestedShares,
      shares: plan.shares,
      remainingShares: plan.shares,
      initialShares: plan.shares,
      soldShares: 0,
      cost: plan.cost,
      initialCost: plan.cost,
      totalCost: plan.totalCost,
      entryPrice: plan.entryPrice,
      entryAsk: executionQuote.bestAsk,
      signalAsk,
      entryFees: plan.fees,
      exitFees: 0,
      fees: plan.fees,
      proceeds: 0,
      payout: 0,
      fills: plan.fills,
      feeRate: plan.feeRate,
      feeExponent: plan.feeExponent,
      openedAt: now,
      mark: null,
      isPartialFill: plan.unfilledShares > EPS,
      unfilledShares: plan.unfilledShares,
      entryReason: `${executionMode === 'SHADOW' ? 'Shadow' : 'Active'} ${sharesPerEntry}-share paper entry: the ${signalSide} ask at $${signalAsk.toFixed(3)} triggered a marketable ${side} buy.`,
    };

    if (executionMode === 'SHADOW') {
      this.shadowPositions.unshift(position);
    } else {
      account.cash = round(account.cash - plan.totalCost);
      position.mark = this.mark(position, executionQuote, now);
      account.positions.unshift(position);
    }
    schedule.executionMode = executionMode;
    schedule.sharesPerEntry = sharesPerEntry;
    schedule.entries.push({
      positionId: id,
      mode: executionMode,
      side,
      signalSide,
      signalAsk,
      shares: plan.shares,
      requestedShares: plan.requestedShares,
      slotIndex: slot.index,
      openedAt: now,
    });
    schedule.entriesOpened = entryNumberInWindow;
    schedule.lastEntrySlotIndex = slot.index;
    schedule.activeEntrySlotStatus = 'FILLED';
    schedule.activeEntrySlotReason = null;
    schedule.lastDecision = {
      status: executionMode === 'SHADOW' ? 'SHADOW_RECORDED' : 'FILLED',
      mode: executionMode,
      side,
      signalSide,
      signalAsk,
      entryAsk: executionQuote.bestAsk,
      entryNumberInWindow,
      shares: plan.shares,
      requestedShares: plan.requestedShares,
      unfilledShares: plan.unfilledShares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      positionId: id,
      at: now,
    };
    this.consumeAskDepth(side, plan.fills, now);
    this.dirty = true;
    record.status = executionMode === 'SHADOW'
      ? `${entryNumberInWindow}/${MAX_FILLED_ENTRIES_PER_WINDOW} shadow entries; waiting for resolution`
      : `${entryNumberInWindow}/${MAX_FILLED_ENTRIES_PER_WINDOW} active entries; holding to resolution`;
    this.log(`15m ${executionMode.toLowerCase()} ${side} entry ${entryNumberInWindow}: ${plan.shares} of ${sharesPerEntry} shares at average $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees.`);
  }

  snapshot() {
    const state = super.snapshot();
    const now = Number(this.now());
    const record = this.records[TIMEFRAME];
    const market = record?.market;
    const schedule = market
      ? this.windowSchedules[String(market.start)] || this.scheduleFor(market)
      : null;
    const account = state.accounts[TIMEFRAME];
    const quotes = Object.fromEntries(SIDES.map(side => {
      const value = record?.quotes?.[side];
      return [side, value ? {
        bestBid: value.bestBid,
        bestAsk: value.bestAsk,
        updatedAt: value.updatedAt,
        exchangeAt: value.exchangeAt,
      } : null];
    }));
    const entryCount = this.filledEntryCount(schedule);
    const executionMode = schedule?.executionMode || this.activationState.mode;
    const sharesPerEntry = Number(schedule?.sharesPerEntry)
      || (executionMode === 'ACTIVE'
        ? Number(this.activationState.activeSharesPerEntry)
        : BASE_SHARES_PER_ENTRY);
    const secondsElapsed = market
      ? Math.max(0, Math.floor((now - Number(market.start)) / 1000))
      : null;
    const entryDelayRemainingSeconds = market
      ? Math.max(0, Math.ceil((Number(market.start) + ENTRY_DELAY_MS - now) / 1000))
      : null;
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      activation: {
        ...this.activationState,
        shadowOpenPositions: this.shadowPositions.length,
        shadowClosedPositions: this.shadowHistory.length,
        nextEntryShares: executionMode === 'ACTIVE' ? sharesPerEntry : BASE_SHARES_PER_ENTRY,
      },
      account,
      accounts: { [TIMEFRAME]: account },
      historyResetRequestId: this.historyResetRequestId,
      ledgerReset: this.ledgerReset,
      currentWindow: {
        title: market?.title || 'Finding the current BTC 15-minute market',
        marketId: market?.id || null,
        slug: market?.slug || null,
        start: market?.start ?? null,
        end: market?.end ?? null,
        secondsElapsed,
        secondsRemaining: market ? Math.max(0, Math.ceil((Number(market.end) - now) / 1000)) : null,
        status: record?.status || 'Discovering current 15-minute market',
        quotes,
        entryDelaySeconds: ENTRY_DELAY_MS / 1000,
        entryDelayRemainingSeconds,
        entryIntervalSeconds: ENTRY_INTERVAL_MS / 1000,
        entrySlotsPerWindow: ENTRY_SLOTS_PER_WINDOW,
        entriesOpened: entryCount,
        executionMode,
        sharesPerEntry,
        shadowEntriesOpened: schedule?.executionMode === 'SHADOW' ? entryCount : 0,
        maxFilledEntries: MAX_FILLED_ENTRIES_PER_WINDOW,
        entryCapReached: entryCount >= MAX_FILLED_ENTRIES_PER_WINDOW,
        activeEntrySlotIndex: schedule?.activeEntrySlotIndex ?? null,
        lastEntrySlotIndex: schedule?.lastEntrySlotIndex ?? -1,
        decision: schedule?.lastDecision || null,
        marketAcceptingOrders: market?.raw?.acceptingOrders !== false && market?.raw?.closed !== true,
      },
      feed: {
        source: 'POLYMARKET_CLOB_WEBSOCKET',
        status: this.clobQuoteWebSocket.status,
        lastBookAt: this.clobQuoteWebSocket.lastBookAt,
        error: this.clobQuoteWebSocket.error,
      },
    };
  }

  exportPaperHistory({ offset = 0, limit = 500 } = {}) {
    const account = this.accounts[TIMEFRAME];
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 500));
    return {
      exportedAt: Number(this.now()),
      strategy: STRATEGY,
      startingCapital: account.initialCapital,
      totalClosed: account.history.length,
      offset: safeOffset,
      limit: safeLimit,
      history: account.history.slice(safeOffset, safeOffset + safeLimit),
      openPositions: account.positions,
      activation: this.activationState,
      shadowHistory: this.shadowHistory.slice(0, safeLimit),
      shadowPositions: this.shadowPositions,
    };
  }
}

OppositeCheapSide15mBot.STRATEGY = STRATEGY;
OppositeCheapSide15mBot.STARTING_CAPITAL = STARTING_CAPITAL;
OppositeCheapSide15mBot.PREVIOUS_STRATEGY_IDS = PREVIOUS_STRATEGY_IDS;
OppositeCheapSide15mBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
OppositeCheapSide15mBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
OppositeCheapSide15mBot.planMarketBuy = planMarketBuy;
OppositeCheapSide15mBot.BASE_SHARES_PER_ENTRY = BASE_SHARES_PER_ENTRY;
OppositeCheapSide15mBot.WIN_SHARES_PER_ENTRY = WIN_SHARES_PER_ENTRY;

module.exports = OppositeCheapSide15mBot;
