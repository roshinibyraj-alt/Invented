'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
test('real process migrates the active band ledger once without clearing history or positions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prewindow-ladder-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const now = Date.now(), start = Math.floor(now / 300000) * 300000;
  const Bot = require('../fair-value-edge-bot');
  const PreviousStrategyId = Bot.PREVIOUS_STRATEGY_ID;
  const oldTrade = {
    id: 'preserved-closed-trade', strategyId: PreviousStrategyId,
    side: 'UP', windowStart: start - 300000, windowEnd: start, timeframe: '5m',
    shares: 5, initialShares: 5, cost: 3.3, initialCost: 3.3, entryPrice: 0.66,
    entryFees: 0, exitFees: 0, fees: 0, proceeds: 0, payout: 0,
    pnl: -3.3, feeRate: 0, feeExponent: 1, openedAt: start - 299000,
    closedAt: start - 1000, status: 'RESOLVED',
  };
  const openPosition = {
    id: 'preserved-open-position',
    strategyId: PreviousStrategyId,
    side: 'DOWN',
    initialShares: 5,
    shares: 5,
    cost: 3.3,
    initialCost: 3.3,
    entryPrice: 0.66,
    entryFees: 0,
    proceeds: 0,
    windowStart: start,
    windowEnd: start + 300000,
    entryIndex: 1,
    stopLossBid: 0.36,
    openedAt: start + 1000,
  };
  fs.writeFileSync(file, JSON.stringify({
    strategyId: oldTrade.strategyId,
    historyResetRequestId: Bot.RESET_REQUEST_ID,
    ledgerReset: { at: 1234, requestId: Bot.RESET_REQUEST_ID, initialCapital: 20_000, permanentlyCleared: true },
    accounts: { '5m': { initialCapital: 20_000, cash: 19_996.7,
      positions: [openPosition], history: [oldTrade], equityCurve: [] } },
    recoveryState: { trackingStartedAt: start, active: true, lossToRecoverUsd: 10,
      targetNetPnlUsd: 30, realizedBaselineUsd: -20, sourceWindowStart: start - 300000,
      sourceWindowNetPnl: -10, startedAt: start },
  }));

  let migrationAt = null;
  for (let run = 0; run < 2; run += 1) {
    const portServer = net.createServer();
    await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
    const port = portServer.address().port;
    await new Promise(resolve => portServer.close(resolve));
    const child = spawn(process.execPath, ['index.js'], {
      cwd: path.join(__dirname, '..'),
      env: { PATH: process.env.PATH, PORT: String(port), PAPER_LEDGER_PATH: file, LIVE_TRADING: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    t.after(() => { if (child.exitCode == null) child.kill('SIGKILL'); });

    let state;
    for (let i = 0; i < 60; i += 1) {
      if (child.exitCode != null) throw new Error(`Process exited: ${output}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/state`);
        if (response.ok) { state = await response.json(); break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(state, `HTTP startup timed out: ${output}`);
    assert.equal(state.strategy.id, Bot.STRATEGY.id);
    assert.match(state.strategy.name, /reversed band martingale/i);
    assert.match(state.strategy.entryRule, /wait 30 seconds/i);
    assert.match(state.strategy.sizing, /80, 40, 20, 10, then 5 shares/i);
    assert.match(state.strategy.sizing, /800, 400, 200, 100, then 50 shares/i);
    assert.equal(state.strategy.liveTradingEnabled, false);
    assert.equal(state.strategy.startingCapital, 20_000);
    assert.equal(state.strategy.triggerPriceMin, 0.65);
    assert.equal(state.strategy.triggerPriceMaxExclusive, 0.68);
    assert.match(state.strategy.sideMapping, /UP-side band signal buys DOWN/);
    assert.match(state.strategy.priceBandAppliesTo, /signal-side ask only/);
    assert.equal(state.model.type, 'Reversed five-entry price-band martingale');
    assert.equal(state.feed.btcPriceFeed, 'NOT_USED');
    assert.equal(state.accounts['5m'].cash, 19_996.7);
    assert.equal(state.accounts['5m'].initialCapital, 20_000);
    assert.equal(state.accounts['5m'].history.length, 1);
    assert.equal(state.accounts['5m'].history[0].id, 'preserved-closed-trade');
    assert.equal(state.accounts['5m'].positions.length, 1);
    assert.equal(state.accounts['5m'].positions[0].id, 'preserved-open-position');
    assert.equal(state.accounts['5m'].positions[0].side, 'DOWN');
    assert.equal(state.historyResetRequestId, Bot.RESET_REQUEST_ID);
    assert.equal(state.ledgerReset.at, 1234);
    assert.equal(state.ledgerReset.permanentlyCleared, true);
    assert.equal(state.strategyMigration.preservedClosed, 1);
    assert.equal(state.strategyMigration.preservedOpen, 1);
    if (run === 0) migrationAt = state.strategyMigration.at;
    assert.equal(state.strategyMigration.at, migrationAt);
    const archives = fs.readdirSync(dir).filter(name => name.includes('.archive-'));
    assert.equal(archives.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(file)).strategyId, state.strategy.id);
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
