'use strict';

async function restoreOrResetLedger(bot, savedLedger, strategyId) {
  const savedStrategyId = savedLedger?.snapshot?.strategy?.id || savedLedger?.strategyId;
  if (savedLedger && savedStrategyId === strategyId) {
    bot.restoreLedger(savedLedger);
    await bot.flushLedger();
    return 'restored';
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

  const { ProbabilityBot: Bot } = require('./probability-bot');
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

  console.log(`MODE: PAPER ONLY -- BTC 5m independent timed phases. Buy 50 shares every 15 seconds from 0-90s on the currently cheaper side strictly below $0.50; from 105-195s buy the currently more expensive side strictly above $0.50. Side selection is independent at each slot with no lock or earlier-entry requirement. TP: $0.99 bid credited at synthetic $1/share. SL: $0.01 bid, filled at available bids. Remaining shares await official settlement. ${bot.entriesPaused ? 'New paper entries paused.' : 'New paper entries enabled.'} Cash, fresh-book, visible-depth, and fee safeguards remain; no live execution.`);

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
