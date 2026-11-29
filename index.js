'use strict';

async function restoreOrResetLedger(bot, savedLedger, strategyId) {
  const savedStrategyId = savedLedger?.snapshot?.strategy?.id || savedLedger?.strategyId;
  if (savedLedger && savedStrategyId === strategyId) {
    bot.restoreLedger(savedLedger);
    await bot.flushLedger();
    return 'restored';
  }
  if (savedLedger && ['invented-btc5m-independent-phases-tpsl-v6', 'invented-btc5m-cheap-only-tpsl-v7']
    .includes(savedStrategyId) && strategyId === 'invented-btc5m-dual-box-maker-adaptive-v8') {
    if (!bot.ledgerStore?.archive) throw new Error('Cannot reset without archiving the prior paper ledger.');
    await bot.ledgerStore.archive(savedLedger);
    bot.ledgerReset = { at: bot.now(), fromStrategyId: savedStrategyId, toStrategyId: strategyId,
      initialCapital: 1500, reason: 'User requested fresh history, balance, and positions for the dual-box strategy.' };
    bot.log('Archived the prior paper ledger; reset to $1,500 with empty history and no positions for the dual-box strategy.');
    await bot.flushLedger();
    return 'reset';
  }
  if (savedLedger && savedStrategyId === 'invented-btc5m-independent-phases-tpsl-v6'
    && strategyId === 'invented-btc5m-cheap-only-tpsl-v7') {
    // Keep processed late slots processed even though their new selection rule is cheap-only.
    const windowSchedules = Object.fromEntries(Object.entries(savedLedger.windowSchedules || {}).map(([key, schedule]) =>
      [key, { ...schedule, attempts: Object.fromEntries(Object.entries(schedule.attempts || {}).map(([slot, attempt]) =>
        [slot.replace(/^expensive-/, 'lateCheap-'), attempt])) }]));
    bot.restoreLedger({ ...savedLedger, strategyId, windowSchedules });
    bot.log('Switched to cheap-only entries; existing paper history, positions, and processed slots preserved.');
    await bot.flushLedger();
    return 'migrated';
  }
  if (savedLedger) {
    if (!bot.ledgerStore?.archive) throw new Error('Cannot replace the strategy without archiving the prior paper ledger.');
    await bot.ledgerStore.archive(savedLedger);
    bot.ledgerReset = { at: bot.now(), fromStrategyId: savedStrategyId, toStrategyId: strategyId,
      initialCapital: 1500, reason: 'User requested a fresh paper ledger for the updated strategy.' };
    bot.log('Previous paper ledger archived; started a fresh ledger for the new strategy.', {
      type: 'LEDGER_RESET',
      now: Date.now(),
    });
    await bot.flushLedger();
    return 'reset';
  }
  return 'fresh';
}

async function main() {
  if (process.env.LIVE_TRADING === 'true') {
    console.error('Live execution was removed. Unset LIVE_TRADING; this bot runs in demo mode only.');
    process.exitCode = 1;
    return;
  }

  const { DualBoxBot: Bot } = require('./dual-box-bot');
  const startServer = require('./server');
  const fs = require('node:fs');
  const path = require('node:path');
  const PaperLedgerStore = require('./paper-ledger-store');
  const ledgerPath = process.env.PAPER_LEDGER_PATH || null;
  const ledgerStore = ledgerPath ? new PaperLedgerStore(ledgerPath) : null;
  if (ledgerPath && !fs.existsSync(path.dirname(ledgerStore.filePath))) {
    throw new Error(`Paper-history storage is not mounted at ${path.dirname(ledgerStore.filePath)}.`);
  }
  const bot = new Bot({ ledgerStore });
  const savedLedger = ledgerStore?.load() || PaperLedgerStore.decodeBootstrap(process.env.PAPER_LEDGER_BOOTSTRAP);
  await restoreOrResetLedger(bot, savedLedger, Bot.STRATEGY.id);
  await bot.flushLedger();
  bot.start();
  const server = startServer(bot, process.env.PORT || 3000);

  console.log(`MODE: PAPER ONLY -- BTC 5m dual independent boxes. Post-only $0.45 limit buys, 100 shares base per side, with 500 ms submission latency and Polymarket market WebSocket trade/book updates. TP: $0.99 bid credited at synthetic $1/share; SL: $0.01 bid, visible-bid fills. User-requested zero fees on all exits; maker rebates are estimated from simulated rolling 30-day volume. No live execution.`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    bot.stop();
    const forcedExit = setTimeout(() => process.exit(1), 10_000);
    forcedExit.unref?.();
    await bot.flushLedger();
    server.close(() => {
      clearTimeout(forcedExit);
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Fatal startup error:', e);
    process.exit(1);
  });
}

module.exports = { restoreOrResetLedger };
