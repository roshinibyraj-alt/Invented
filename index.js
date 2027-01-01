'use strict';

const HISTORY_RESET_REQUEST_ID = 'fractal1m-fresh-paper-20261130-v1';
const BOX_HISTORY_RESET_REQUEST_ID = 'rotating-boxes-fresh-paper-20261201-v1';
const BOX_STRATEGY_ID = 'invented-btc5m-rotating-boxes-v12';
const WickReclaimBot = require('./wick-reclaim-bot');
const IndependentPriceRecoveryBot = require('./independent-price-recovery-bot');
const PostOpenThresholdBot = require('./post-open-threshold-bot');
const BtcOneMinutePatternBot = require('./btc-one-minute-pattern-bot');
const BtcDirectMoveBot = require('./btc-direct-move-bot');
const HfSampleSwingBot = require('./hf-sample-swing-bot');
const PriceRungLadderBot = require('./price-rung-ladder-bot');
const BtcPrewindowLadderBot = require('./btc-prewindow-ladder-bot');
const AutonomousProbabilityBot = require('./autonomous-probability-bot');
const ClobDipStrategyBot = require('./clob-dip-strategy-bot');
const FairValueEdgeBot = require('./fair-value-edge-bot');
const MacdEma15mBot = require('./macd-ema-15m-bot');
const DipRecovery15mBot = require('./dip-recovery-15m-bot');
const OppositeCheapSide15mBot = require('./opposite-cheap-side-15m-bot');
const WICK_STRATEGY_ID = WickReclaimBot.STRATEGY.id;
const WICK_HISTORY_RESET_REQUEST_ID = WickReclaimBot.RESET_REQUEST_ID;
const PRICE_RECOVERY_STRATEGY_ID = PostOpenThresholdBot.STRATEGY.id;
const PRICE_RECOVERY_RESET_REQUEST_ID = PostOpenThresholdBot.RESET_REQUEST_ID;
const PREVIOUS_PRICE_RECOVERY_STRATEGY_ID = PostOpenThresholdBot.PREVIOUS_STRATEGY_ID;
async function restoreOrResetLedger(bot, savedLedger, strategyId) {
  const savedStrategyId = savedLedger?.snapshot?.strategy?.id || savedLedger?.strategyId;
  if (strategyId === OppositeCheapSide15mBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === OppositeCheapSide15mBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId !== OppositeCheapSide15mBot.PREVIOUS_RESET_REQUEST_ID) {
      throw new Error('The 15-minute opposite-cheap-side ledger has an unexpected reset marker; history was left untouched.');
    }
    if (savedLedger && savedStrategyId !== strategyId
      && !OppositeCheapSide15mBot.PREVIOUS_STRATEGY_IDS.includes(savedStrategyId)) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    let archiveFile = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot replace the 15-minute strategy without archiving the complete previous ledger.');
      }
      const archivePath = await bot.ledgerStore.archive(savedLedger);
      archiveFile = archivePath ? require('node:path').basename(archivePath) : null;
    }
    bot.archiveAndResetPaperHistory(
      savedLedger,
      archiveFile,
      OppositeCheapSide15mBot.RESET_REQUEST_ID,
    );
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === DipRecovery15mBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === DipRecovery15mBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === DipRecovery15mBot.PREVIOUS_RESET_REQUEST_ID) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot reset the current 15-minute paper history without archiving the complete ledger.');
      }
      const archivePath = await bot.ledgerStore.archive(savedLedger);
      bot.archiveAndResetPaperHistory(
        savedLedger,
        archivePath ? require('node:path').basename(archivePath) : null,
        DipRecovery15mBot.RESET_REQUEST_ID,
      );
      await bot.flushLedger();
      return 'reset';
    }
    if (savedLedger && savedStrategyId === DipRecovery15mBot.STRATEGY.id) {
      throw new Error('The current 15-minute paper ledger has an unexpected reset marker; history was left untouched.');
    }
    if (savedLedger) {
      throw new Error(`Cannot preserve the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    bot.archiveAndResetPaperHistory(null, null, DipRecovery15mBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return 'fresh';
  }
  if (strategyId === MacdEma15mBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId) {
      if (savedLedger.historyResetRequestId === MacdEma15mBot.RESET_REQUEST_ID) {
        bot.restoreLedger(savedLedger);
        await bot.flushLedger();
        return 'restored';
      }
    }
    if (savedLedger && savedStrategyId !== strategyId
      && !MacdEma15mBot.PREVIOUS_STRATEGY_IDS.includes(savedStrategyId)) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    let archivePath = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot reset the 15-minute EMA paper history without archiving the complete ledger.');
      }
      archivePath = await bot.ledgerStore.archive(savedLedger);
    }
    bot.archiveAndResetPaperHistory(
      savedLedger,
      archivePath ? require('node:path').basename(archivePath) : null,
      MacdEma15mBot.RESET_REQUEST_ID,
    );
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === FairValueEdgeBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId) {
      if (savedLedger.historyResetRequestId === FairValueEdgeBot.RESET_REQUEST_ID) {
        bot.restoreLedger(savedLedger);
        await bot.flushLedger();
        return 'restored';
      }
    }
    if (savedLedger && ![
      strategyId,
      ...FairValueEdgeBot.PREVIOUS_STRATEGY_IDS,
    ].includes(savedStrategyId)) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    // This strategy change was explicitly approved with permanent ledger
    // deletion. Do not archive this ledger; resetPaperHistory records the
    // counts cleared in the new reset marker.
    bot.resetPaperHistory(savedLedger, null, FairValueEdgeBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === ClobDipStrategyBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === ClobDipStrategyBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && ClobDipStrategyBot.MIGRATABLE_STRATEGY_IDS.includes(savedStrategyId)) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot reset the existing paper history without first archiving the complete ledger.');
      }
      const archive = await bot.ledgerStore.archive(savedLedger);
      bot.resetPaperHistory(savedLedger, archive, ClobDipStrategyBot.RESET_REQUEST_ID);
      await bot.flushLedger();
      return 'reset';
    }
    if (savedLedger && ![
      strategyId,
      ...ClobDipStrategyBot.PREVIOUS_STRATEGY_IDS,
    ].includes(savedStrategyId)) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    let archive = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot reset history without first archiving the complete existing paper ledger.');
      }
      archive = await bot.ledgerStore.archive(savedLedger);
    }
    bot.resetPaperHistory(savedLedger, archive, ClobDipStrategyBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === AutonomousProbabilityBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === AutonomousProbabilityBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && ![
      strategyId,
      AutonomousProbabilityBot.PREVIOUS_STRATEGY_ID,
    ].includes(savedStrategyId)) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    let archive = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot reset history without first archiving the complete existing paper ledger.');
      }
      archive = await bot.ledgerStore.archive(savedLedger);
    }
    bot.resetPaperHistory(savedLedger, archive, AutonomousProbabilityBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === PriceRungLadderBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === PriceRungLadderBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    const previousStrategyIds = PriceRungLadderBot.PREVIOUS_STRATEGY_IDS
      || [PriceRungLadderBot.PREVIOUS_STRATEGY_ID];
    if (savedLedger && ![
      strategyId,
      ...previousStrategyIds,
      BtcDirectMoveBot.STRATEGY.id,
    ].includes(savedStrategyId)) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    const archive = savedLedger
      ? await (async () => {
        if (!bot.ledgerStore?.archive) {
          throw new Error('Cannot replace this strategy without a complete paper-ledger archive.');
        }
        return bot.ledgerStore.archive(savedLedger);
      })()
      : null;
    bot.resetPaperHistory(savedLedger, archive, PriceRungLadderBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === HfSampleSwingBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === HfSampleSwingBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && savedStrategyId !== HfSampleSwingBot.PREVIOUS_STRATEGY_ID) {
      throw new Error(`Cannot replace the unexpected paper ledger (${savedStrategyId || 'unknown strategy'}); the ledger was left untouched.`);
    }
    const archive = savedLedger
      ? await (async () => {
        if (!bot.ledgerStore?.archive) {
          throw new Error('Cannot replace this strategy without a complete paper-ledger archive.');
        }
        return bot.ledgerStore.archive(savedLedger);
      })()
      : null;
    bot.resetPaperHistory(savedLedger, archive, HfSampleSwingBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === BtcDirectMoveBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === BtcDirectMoveBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    const archive = savedLedger
      ? await (async () => {
        if (!bot.ledgerStore?.archive) {
          throw new Error('Cannot replace this strategy without a complete paper-ledger archive.');
        }
        return bot.ledgerStore.archive(savedLedger);
      })()
      : null;
    bot.resetPaperHistory(savedLedger, archive, BtcDirectMoveBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === BtcPrewindowLadderBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === BtcPrewindowLadderBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === BtcPrewindowLadderBot.PREVIOUS_ACTIVE_RESET_REQUEST_ID) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot reset the current BTC paper ledger without archiving it first.');
      }
      const archive = await bot.ledgerStore.archive(savedLedger);
      bot.resetPaperHistory(savedLedger, archive, BtcPrewindowLadderBot.RESET_REQUEST_ID);
      await bot.flushLedger();
      return 'reset';
    }
    if (savedLedger && savedStrategyId === BtcPrewindowLadderBot.PREVIOUS_SINGLE_ENTRY_STRATEGY_ID
      && savedLedger.historyResetRequestId === BtcPrewindowLadderBot.PREVIOUS_SINGLE_ENTRY_RESET_REQUEST_ID) {
      bot.migratePreviousSingleEntryLedger(savedLedger);
      await bot.flushLedger();
      return 'migrated';
    }
    if (savedLedger && savedStrategyId === BtcPrewindowLadderBot.PREVIOUS_STOP_STRATEGY_ID
      && savedLedger.historyResetRequestId === BtcPrewindowLadderBot.PREVIOUS_STOP_RESET_REQUEST_ID) {
      bot.migrateStopLossRemovalLedger(savedLedger);
      await bot.flushLedger();
      return 'migrated';
    }
    if (savedLedger && savedStrategyId === BtcPrewindowLadderBot.PREVIOUS_STRATEGY_ID
      && savedLedger.historyResetRequestId === BtcPrewindowLadderBot.PREVIOUS_RESET_REQUEST_ID) {
      bot.migratePreviousStrategyLedger(savedLedger);
      await bot.flushLedger();
      return 'migrated';
    }
    if (savedLedger) {
      throw new Error(`Cannot safely migrate the existing BTC paper ledger (${savedStrategyId || 'unknown strategy'}); the current ledger was left untouched.`);
    }
    bot.resetPaperHistory(null, null, BtcPrewindowLadderBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === BtcOneMinutePatternBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === BtcOneMinutePatternBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    let archive = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) {
        throw new Error('Cannot replace this strategy without archiving the previous paper ledger.');
      }
      archive = await bot.ledgerStore.archive(savedLedger);
    }
    bot.resetPaperHistory(savedLedger, archive, BtcOneMinutePatternBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === PRICE_RECOVERY_STRATEGY_ID) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === PRICE_RECOVERY_RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && ![
      strategyId,
      PREVIOUS_PRICE_RECOVERY_STRATEGY_ID,
      'invented-btc5m-post-open-dual-trigger-market-v2',
      'invented-btc5m-paired-binary-tp-v1',
      'invented-btc5m-post-open-threshold-rearm-v1',
      IndependentPriceRecoveryBot.STRATEGY.id,
      WICK_STRATEGY_ID,
      'invented-btc5m-wick-reclaim-v1',
      'invented-btc5m-independent-price-recovery-ladder-v1',
      'invented-btc5m-independent-price-recovery-ladder-v2',
      'invented-btc5m-independent-price-recovery-ladder-v3',
    ].includes(savedStrategyId)) {
      throw new Error('Unexpected ledger identity; refusing to archive or reset a different bot.');
    }
    const archive = savedLedger
      ? await (async () => {
        if (!bot.ledgerStore?.archive) {
          throw new Error('Cannot replace the strategy without a complete paper-ledger archive.');
        }
        return bot.ledgerStore.archive(savedLedger);
      })()
      : null;
    bot.resetPaperHistory(savedLedger, archive, PRICE_RECOVERY_RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === IndependentPriceRecoveryBot.STRATEGY.id) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === IndependentPriceRecoveryBot.RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && savedStrategyId === IndependentPriceRecoveryBot.PREVIOUS_STRATEGY_ID) {
      bot.restoreLedger({ ...savedLedger, strategyId });
      bot.log('Activated the legacy recovery strategy while preserving its paper ledger.');
      await bot.flushLedger();
      return 'migrated';
    }
    if (savedLedger && ![
      strategyId,
      IndependentPriceRecoveryBot.PREVIOUS_STRATEGY_ID,
      WICK_STRATEGY_ID,
      'invented-btc5m-wick-reclaim-v1',
      'invented-btc5m-independent-price-recovery-ladder-v1',
      'invented-btc5m-independent-price-recovery-ladder-v2',
      'invented-btc5m-independent-price-recovery-ladder-v3',
    ].includes(savedStrategyId)) {
      throw new Error('Unexpected ledger identity; refusing to archive or reset a different bot.');
    }
    const archive = savedLedger
      ? await (async () => {
        if (!bot.ledgerStore?.archive) {
          throw new Error('Cannot replace the strategy without a complete paper-ledger archive.');
        }
        return bot.ledgerStore.archive(savedLedger);
      })()
      : null;
    bot.resetPaperHistory(savedLedger, archive, IndependentPriceRecoveryBot.RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === WICK_STRATEGY_ID) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === WICK_HISTORY_RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && ![
      strategyId,
      BOX_STRATEGY_ID,
      'invented-btc5m-dual-box-taker-adaptive-v10',
      'invented-btc5m-fractal1m-v11',
      'invented-btc5m-wick-reclaim-v1',
    ].includes(savedStrategyId)) {
      throw new Error('Unexpected ledger identity; refusing to archive or reset a different bot.');
    }
    let archive = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) throw new Error('Cannot replace the strategy without a complete paper-ledger archive.');
      archive = await bot.ledgerStore.archive(savedLedger);
    }
    bot.resetPaperHistory(savedLedger, archive, WICK_HISTORY_RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === BOX_STRATEGY_ID) {
    if (savedLedger && savedStrategyId === strategyId
      && savedLedger.historyResetRequestId === BOX_HISTORY_RESET_REQUEST_ID) {
      bot.restoreLedger(savedLedger);
      await bot.flushLedger();
      return 'restored';
    }
    if (savedLedger && ![
      strategyId,
      'invented-btc5m-fractal1m-v11',
      'invented-btc5m-dual-box-taker-adaptive-v10',
    ].includes(savedStrategyId)) {
      throw new Error('Unexpected ledger identity; refusing to reset a different bot.');
    }
    let archive = null;
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) throw new Error('Cannot reset paper history without a complete backup.');
      archive = await bot.ledgerStore.archive(savedLedger);
    }
    bot.resetPaperHistory(savedLedger, archive, BOX_HISTORY_RESET_REQUEST_ID);
    await bot.flushLedger();
    return savedLedger ? 'reset' : 'fresh';
  }
  if (strategyId === 'invented-btc5m-fractal1m-v11'
    && savedLedger?.historyResetRequestId !== HISTORY_RESET_REQUEST_ID) {
    if (savedLedger && ![strategyId, 'invented-btc5m-dual-box-taker-adaptive-v10'].includes(savedStrategyId)) {
      throw new Error('Unexpected ledger identity; refusing to reset a different bot.');
    }
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) throw new Error('Cannot reset paper history without a complete backup.');
      const archive = await bot.ledgerStore.archive(savedLedger);
      bot.resetPaperHistory(savedLedger, archive, HISTORY_RESET_REQUEST_ID);
      await bot.flushLedger();
      return 'reset';
    }
    bot.historyResetRequestId = HISTORY_RESET_REQUEST_ID;
    return 'fresh';
  }
  if (savedLedger && savedStrategyId === strategyId) {
    bot.restoreLedger(savedLedger);
    await bot.flushLedger();
    return 'restored';
  }
  if (strategyId === 'invented-btc5m-fractal1m-v11') {
    if (savedLedger && savedStrategyId !== 'invented-btc5m-dual-box-taker-adaptive-v10') {
      throw new Error('Unsupported prior ledger for fractal migration; refusing to reset history.');
    }
    if (savedLedger) {
      if (!bot.ledgerStore?.archive) throw new Error('Cannot replace strategy without a backup of the preserved ledger.');
      const archive = await bot.ledgerStore.archive(savedLedger);
      bot.restoreLedger(savedLedger);
      bot.strategyMigration.backupFile = require('node:path').basename(archive);
      await bot.flushLedger();
      return 'migrated';
    }
    return 'fresh';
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
    bot.ledgerReset = { at: typeof bot.now === 'function' ? bot.now() : Date.now(), fromStrategyId: savedStrategyId, toStrategyId: strategyId,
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

  const Bot = OppositeCheapSide15mBot;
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
  if (typeof bot.ensureStartingCapital === 'function') {
    bot.ensureStartingCapital(Bot.STARTING_CAPITAL);
  }
  await bot.flushLedger();
  bot.start();
  const server = startServer(bot, process.env.PORT || 3000);

  console.log('MODE: PAPER ONLY -- BTC 15m: shadow 300-share entries wait for a net losing window; then trade from 300 shares, use 600 after active wins, and return to shadow after an active loss. Preserve the 9:00 start, 45-second blocks, opposite-side market buys, strict $0.20-$0.40 signal band, three-entry cap, and resolution exits. No wallet signing or live orders.');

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

module.exports = {
  restoreOrResetLedger, HISTORY_RESET_REQUEST_ID, BOX_HISTORY_RESET_REQUEST_ID,
  WICK_HISTORY_RESET_REQUEST_ID, PRICE_RECOVERY_RESET_REQUEST_ID,
  BTC_ONE_MINUTE_PATTERN_RESET_REQUEST_ID: BtcOneMinutePatternBot.RESET_REQUEST_ID,
  BTC_DIRECT_MOVE_RESET_REQUEST_ID: BtcDirectMoveBot.RESET_REQUEST_ID,
  HF_SAMPLE_SWING_RESET_REQUEST_ID: HfSampleSwingBot.RESET_REQUEST_ID,
  BTC_PREWINDOW_LADDER_RESET_REQUEST_ID: BtcPrewindowLadderBot.RESET_REQUEST_ID,
  AUTONOMOUS_PROBABILITY_RESET_REQUEST_ID: AutonomousProbabilityBot.RESET_REQUEST_ID,
  CLOB_DIP_STRATEGY_RESET_REQUEST_ID: ClobDipStrategyBot.RESET_REQUEST_ID,
  MACD_EMA_15M_RESET_REQUEST_ID: MacdEma15mBot.RESET_REQUEST_ID,
  DIP_RECOVERY_15M_STRATEGY_ID: DipRecovery15mBot.STRATEGY.id,
  OPPOSITE_CHEAP_SIDE_15M_STRATEGY_ID: OppositeCheapSide15mBot.STRATEGY.id,
};
