'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { buildFixedShareBuyPlan } = require('./macd-ema-15m-bot');

const TIMEFRAME = '15m';
const STARTING_CAPITAL = 10_000;
const WINDOW_DURATION_MS = 15 * 60_000;
const ENTRY_MIN_ASK = 0.55;
const ENTRY_MAX_ASK = 0.60;
const MAX_SCHEDULES = 600;
const EPS = 1e-7;
const SIDES = Object.freeze(['UP', 'DOWN']);
const DIP_LEVELS = Object.freeze(
  Array.from({ length: 8 }, (_, index) => ({
    dipBelow: Number((0.40 - index * 0.05).toFixed(2)),
    shares: (index + 1) * 100,
  })),
);
const STRATEGY = Object.freeze({
  id: 'invented-btc15m-clob-dip-recovery-rungs-v1',
  name: 'BTC 15m · CLOB dip recovery ladder',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze([TIMEFRAME]),
  windowDurationMs: WINDOW_DURATION_MS,
  startingCapital: STARTING_CAPITAL,
  dipLevels: DIP_LEVELS,
  entryMinAsk: ENTRY_MIN_ASK,
  entryMaxAsk: ENTRY_MAX_ASK,
  entryBehavior: 'Track UP and DOWN asks independently. A side arms each rung when its best ask falls strictly below that rung. When the same side recovers to an ask from $0.55 through $0.60, buy that rung’s fixed share amount once.',
  entryRule: 'The entry is on the dipped-and-recovered side, not the opposite side. Each rung can fill once per 15-minute window. After the first fill, lock all further entries in that window to the purchased side.',
  execution: 'Paper-only. Require a fresh matching CLOB book, enough visible ask depth for the full rung, and enough cash including market fees. Consume asks only through $0.60; do not record partial fills.',
  exitRule: 'Do not sell positions within the window. Hold every filled rung to the official Polymarket market resolution.',
  warning: 'This is a paper simulation, not a profitability guarantee. Full entries require visible CLOB depth and cash for the entire rung plus fees.',
});

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function normalizePosition(position, defaultStatus = 'OPEN') {
  const entryFees = Number(position.entryFees ?? position.fees ?? 0);
  const exitFees = Number(position.exitFees ?? 0);
  return {
    ...position,
    entryFees: Number.isFinite(entryFees) ? entryFees : 0,
    exitFees: Number.isFinite(exitFees) ? exitFees : 0,
    fees: Number.isFinite(Number(position.fees))
      ? Number(position.fees)
      : (Number.isFinite(entryFees) ? entryFees : 0) + (Number.isFinite(exitFees) ? exitFees : 0),
    feeRate: Number.isFinite(Number(position.feeRate)) ? Number(position.feeRate) : 0,
    feeExponent: Number.isFinite(Number(position.feeExponent)) ? Number(position.feeExponent) : 1,
    initialShares: Number(position.initialShares ?? position.shares ?? 0),
    initialCost: Number(position.initialCost ?? position.cost ?? 0),
    status: position.status || defaultStatus,
  };
}

function blankRungs() {
  return Object.fromEntries(DIP_LEVELS.map(({ dipBelow, shares }) => [
    dipBelow.toFixed(2),
    {
      dipBelow,
      shares,
      armed: false,
      filled: false,
      blocked: false,
      armedAt: null,
      filledAt: null,
      positionId: null,
    },
  ]));
}

class DipRecovery15mBot extends CalibratedBot {
  constructor(options = {}) {
    super({ ...options, timeframes: [TIMEFRAME] });
    this.accounts = { [TIMEFRAME]: emptyAccount() };
    this.useClobQuoteStream = true;
    this.windowSchedules = {};
    this.events = [];
    this.ledgerReset = null;
    this.strategyMigration = null;
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      const openPositions = this.accounts[TIMEFRAME].positions
        .filter(position => Number(position.windowStart) === Number(market.start));
      const sides = [...new Set(openPositions.map(position => position.side).filter(side => SIDES.includes(side)))];
      const schedule = {
        windowStart: Number(market.start),
        lockedSide: sides.length === 1 ? sides[0] : null,
        ambiguousExistingSides: sides.length > 1,
        levels: Object.fromEntries(SIDES.map(side => [side, blankRungs()])),
        entriesOpened: 0,
        lastDecision: null,
      };
      if (schedule.lockedSide) {
        for (const rung of Object.values(schedule.levels[schedule.lockedSide === 'UP' ? 'DOWN' : 'UP'])) {
          rung.blocked = true;
        }
      }
      this.windowSchedules[key] = schedule;
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const oldKey of keys.slice(MAX_SCHEDULES)) delete this.windowSchedules[oldKey];
      this.dirty = true;
    }
    const schedule = this.windowSchedules[key];
    schedule.lockedSide = SIDES.includes(schedule.lockedSide) ? schedule.lockedSide : null;
    schedule.levels ||= Object.fromEntries(SIDES.map(side => [side, blankRungs()]));
    for (const side of SIDES) {
      schedule.levels[side] ||= blankRungs();
      for (const level of DIP_LEVELS) {
        const rungKey = level.dipBelow.toFixed(2);
        schedule.levels[side][rungKey] ||= {
          ...blankRungs()[rungKey],
        };
      }
    }
    schedule.entriesOpened = Math.max(0, Number(schedule.entriesOpened) || 0);
    return schedule;
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || !saved.accounts) {
      throw new Error('Wrong 15-minute dip-recovery paper ledger.');
    }
    const account = saved.accounts[TIMEFRAME];
    if (!account || !Number.isFinite(Number(account.cash))
      || !Array.isArray(account.positions) || !Array.isArray(account.history)) {
      throw new Error('Invalid 15-minute dip-recovery paper account.');
    }
    this.accounts = {
      [TIMEFRAME]: {
        initialCapital: Number(account.initialCapital) || STARTING_CAPITAL,
        cash: Number(account.cash),
        positions: account.positions.map(normalizePosition),
        history: account.history.map(position => normalizePosition(position, 'RESOLVED')),
        equityCurve: Array.isArray(account.equityCurve) ? account.equityCurve : [],
      },
    };
    this.events = Array.isArray(saved.events) ? JSON.parse(JSON.stringify(saved.events)) : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? saved.windowSchedules : {};
    this.ledgerReset = saved.ledgerReset || null;
    this.strategyMigration = saved.strategyMigration || null;
  }

  migrateLedger(saved, archiveFile = null) {
    const oldAccounts = saved?.accounts || saved?.snapshot?.accounts || {};
    const source = oldAccounts[TIMEFRAME]
      || Object.values(oldAccounts).find(account => Array.isArray(account?.history)
        && Array.isArray(account?.positions));
    if (!source || !Number.isFinite(Number(source.cash))
      || !Array.isArray(source.positions) || !Array.isArray(source.history)) {
      throw new Error('The existing paper ledger cannot be migrated safely; it has been left untouched.');
    }

    const preservedAccount = {
      initialCapital: Number.isFinite(Number(source.initialCapital))
        ? Number(source.initialCapital) : STARTING_CAPITAL,
      cash: Number(source.cash),
      positions: source.positions.map(normalizePosition),
      history: source.history.map(position => normalizePosition(position, 'RESOLVED')),
      equityCurve: Array.isArray(source.equityCurve) ? source.equityCurve : [],
    };
    if (preservedAccount.cash < -EPS) {
      throw new Error('The existing paper ledger has invalid negative cash; it has been left untouched.');
    }

    const oldId = saved.strategyId || saved.snapshot?.strategy?.id || null;
    const preservedClosed = preservedAccount.history.length;
    const preservedOpen = preservedAccount.positions.length;
    this.accounts = { [TIMEFRAME]: preservedAccount };
    this.events = Array.isArray(saved.events) ? JSON.parse(JSON.stringify(saved.events)) : [];
    this.windowSchedules = {};
    this.ledgerReset = {
      historyPreserved: true,
      at: Number(this.now()),
      fromStrategyId: oldId,
      toStrategyId: STRATEGY.id,
      preservedClosedTrades: preservedClosed,
      preservedOpenPositions: preservedOpen,
      archiveFile: archiveFile || null,
      reason: 'Changed the strategy while preserving the full paper history, balance, and open positions.',
    };
    this.strategyMigration = this.ledgerReset;
    this.historyResetRequestId = null;
    this.log(`Changed to the 15-minute dip-recovery strategy; preserved ${preservedClosed} closed trades, ${preservedOpen} open positions, and the existing cash balance.`);
    this.dirty = true;
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      accounts: this.accounts,
      events: this.events,
      windowSchedules: this.windowSchedules,
      ledgerReset: this.ledgerReset,
      strategyMigration: this.strategyMigration,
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

  freshEntryQuote(record, market, side, now) {
    const quote = record?.quotes?.[side];
    return Boolean(quote
      && String(quote.tokenId) === String(market?.tokens?.[side])
      && Array.isArray(quote.asks)
      && quote.bestAsk != null
      && Number.isFinite(Number(quote.bestAsk))
      && quote.updatedAt <= now && now - quote.updatedAt <= 3_000
      && quote.exchangeAt <= now && now - quote.exchangeAt <= 3_000);
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== TIMEFRAME || !record || !market) return;
    if (now < Number(market.start) || now >= Number(market.end)) {
      record.status = now < Number(market.start)
        ? 'Waiting for the 15-minute window to open'
        : 'Window ended; positions await official resolution';
      return;
    }

    const schedule = this.scheduleFor(market);
    if (schedule.ambiguousExistingSides) {
      record.status = 'Existing open positions span both sides; no new entries until this window resolves';
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      record.status = 'Market is not accepting orders';
      return;
    }

    for (const side of SIDES) {
      const sideRungs = schedule.levels[side];
      const quote = record.quotes[side];
      if (this.freshEntryQuote(record, market, side, now)) {
        const ask = Number(quote.bestAsk);
        if (!schedule.lockedSide || schedule.lockedSide === side) {
          for (const level of DIP_LEVELS) {
            const rung = sideRungs[level.dipBelow.toFixed(2)];
            if (!rung.armed && !rung.filled && ask < level.dipBelow - EPS) {
              rung.armed = true;
              rung.armedAt = now;
              schedule.lastDecision = {
                status: 'DIP_ARMED',
                side,
                dipBelow: level.dipBelow,
                shares: level.shares,
                ask,
                at: now,
              };
              this.dirty = true;
            }
          }
        }
      }
    }

    if (schedule.lockedSide) {
      const blockedSide = schedule.lockedSide === 'UP' ? 'DOWN' : 'UP';
      for (const rung of Object.values(schedule.levels[blockedSide])) {
        if (!rung.blocked) {
          rung.blocked = true;
          rung.armed = false;
          this.dirty = true;
        }
      }
    }

    const entrySides = schedule.lockedSide ? [schedule.lockedSide] : SIDES;
    let filledThisTick = 0;
    for (const side of entrySides) {
      if (!this.freshEntryQuote(record, market, side, now)) continue;
      const quote = record.quotes[side];
      const ask = Number(quote.bestAsk);
      if (ask < ENTRY_MIN_ASK - EPS || ask > ENTRY_MAX_ASK + EPS) continue;

      for (const level of DIP_LEVELS) {
        const rung = schedule.levels[side][level.dipBelow.toFixed(2)];
        if (!rung.armed || rung.filled || rung.blocked) continue;
        const marketFeesValid = market.feesEnabled === false
          || (Number.isFinite(Number(market.feeSchedule?.rate))
            && Number.isFinite(Number(market.feeSchedule?.exponent)));
        if (!marketFeesValid) {
          record.status = 'Waiting for the market fee schedule';
          continue;
        }
        const plan = buildFixedShareBuyPlan(
          quote,
          market,
          Number(this.accounts[TIMEFRAME].cash),
          level.shares,
          ENTRY_MAX_ASK,
        );
        if (!plan) {
          record.status = `Waiting for full ${level.shares}-share ${side} depth and cash at or below $${ENTRY_MAX_ASK.toFixed(2)}`;
          schedule.lastDecision = {
            status: 'WAITING_FOR_FULL_FILL',
            side,
            dipBelow: level.dipBelow,
            shares: level.shares,
            ask,
            at: now,
          };
          continue;
        }
        const id = `dip15m-${market.start}-${side}-${level.dipBelow.toFixed(2)}`;
        const position = {
          id,
          strategyId: STRATEGY.id,
          timeframe: TIMEFRAME,
          marketId: market.id,
          marketSlug: market.slug,
          title: market.title,
          tokenId: market.tokens[side],
          side,
          signalSide: side,
          entrySide: side,
          windowStart: Number(market.start),
          windowEnd: Number(market.end),
          status: 'OPEN',
          requestedShares: level.shares,
          shares: plan.shares,
          initialShares: plan.shares,
          cost: plan.cost,
          initialCost: plan.cost,
          totalCost: plan.totalCost,
          entryPrice: plan.entryPrice,
          entryAsk: ask,
          triggerPrice: level.dipBelow,
          dipLevel: level.dipBelow,
          dipLevelShares: level.shares,
          feeRate: plan.feeRate,
          feeExponent: plan.feeExponent,
          entryFees: plan.fees,
          exitFees: 0,
          fees: plan.fees,
          proceeds: 0,
          payout: 0,
          fills: plan.fills,
          openedAt: now,
          entryModel: '15-minute Polymarket CLOB dip-recovery ladder',
          entryReason: `The ${side} ask dipped below $${level.dipBelow.toFixed(2)} and recovered into the $${ENTRY_MIN_ASK.toFixed(2)}–$${ENTRY_MAX_ASK.toFixed(2)} entry band; bought ${level.shares} shares on that same side.`,
          mark: null,
        };

        const account = this.accounts[TIMEFRAME];
        account.cash = Number((account.cash - plan.totalCost).toFixed(5));
        position.mark = this.mark(position, quote, now);
        account.positions.unshift(position);
        rung.filled = true;
        rung.filledAt = now;
        rung.positionId = id;
        rung.armed = false;
        schedule.entriesOpened += 1;
        schedule.lockedSide = side;
        schedule.lastDecision = {
          status: 'TRADED',
          side,
          dipBelow: level.dipBelow,
          shares: plan.shares,
          triggerAsk: ask,
          averageEntryPrice: plan.entryPrice,
          fees: plan.fees,
          positionId: id,
          at: now,
        };
        this.dirty = true;
        filledThisTick += 1;
        this.log(`15m ${side}: ${level.shares} shares after a dip below $${level.dipBelow.toFixed(2)} recovered to $${ask.toFixed(4)}; average fill $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees.`);

        const blockedSide = side === 'UP' ? 'DOWN' : 'UP';
        for (const blockedRung of Object.values(schedule.levels[blockedSide])) {
          blockedRung.blocked = true;
          blockedRung.armed = false;
        }
      }
    }

    const openCount = this.accounts[TIMEFRAME].positions
      .filter(position => Number(position.windowStart) === Number(market.start)).length;
    if (filledThisTick) {
      record.status = `Filled ${filledThisTick} rung${filledThisTick === 1 ? '' : 's'} on ${schedule.lockedSide}; later entries stay on that side and all positions hold to settlement`;
    } else if (schedule.lockedSide) {
      record.status = `${schedule.lockedSide} locked after ${openCount} filled position${openCount === 1 ? '' : 's'}; waiting for armed dips to recover into $0.55–$0.60`;
    } else {
      record.status = 'Watching fresh UP and DOWN CLOB asks for dips below each rung';
    }
  }

  snapshot() {
    const state = super.snapshot();
    const now = Number(this.now());
    const record = this.records[TIMEFRAME];
    const market = record?.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || null : null;
    const quotes = Object.fromEntries(SIDES.map(side => {
      const value = record?.quotes?.[side];
      return [side, value ? {
        bestBid: value.bestBid,
        bestAsk: value.bestAsk,
        updatedAt: value.updatedAt,
        exchangeAt: value.exchangeAt,
      } : null];
    }));
    const rungStates = schedule
      ? Object.fromEntries(SIDES.map(side => [side, DIP_LEVELS.map(level => ({
        ...schedule.levels[side][level.dipBelow.toFixed(2)],
      }))]))
      : Object.fromEntries(SIDES.map(side => [side, DIP_LEVELS.map(level => ({
        ...level, armed: false, filled: false, blocked: false,
        armedAt: null, filledAt: null, positionId: null,
      }))]));
    const account = state.accounts[TIMEFRAME];
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account,
      accounts: { [TIMEFRAME]: account },
      strategyMigration: this.strategyMigration,
      ledgerReset: this.ledgerReset,
      currentWindow: {
        title: market?.title || 'Finding the current BTC 15-minute market',
        marketId: market?.id || null,
        slug: market?.slug || null,
        start: market?.start ?? null,
        end: market?.end ?? null,
        secondsElapsed: market ? Math.max(0, Math.floor((now - Number(market.start)) / 1000)) : null,
        secondsRemaining: market ? Math.max(0, Math.ceil((Number(market.end) - now) / 1000)) : null,
        status: record?.status || 'Discovering current 15-minute market',
        quotes,
        lockedSide: schedule?.lockedSide || null,
        entriesOpened: schedule?.entriesOpened || 0,
        levels: rungStates,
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

  liveQuotesSnapshot() {
    return super.liveQuotesSnapshot(TIMEFRAME);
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
      strategyMigration: this.strategyMigration,
    };
  }
}

DipRecovery15mBot.STRATEGY = STRATEGY;
DipRecovery15mBot.STARTING_CAPITAL = STARTING_CAPITAL;
DipRecovery15mBot.PREVIOUS_STRATEGY_ID = 'invented-btc15m-ema-crossover-paper-v1';
DipRecovery15mBot.DIP_LEVELS = DIP_LEVELS;
DipRecovery15mBot.buildFixedShareBuyPlan = buildFixedShareBuyPlan;

module.exports = DipRecovery15mBot;
