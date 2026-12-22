'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
test('real process archives and resets the previous CLOB dip history for momentum strategy', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prewindow-ladder-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const now = Date.now(), start = Math.floor(now / 300000) * 300000 - 300000;
  const Bot = require('../clob-dip-strategy-bot');
  const PreviousStrategyId = Bot.MIGRATABLE_STRATEGY_IDS[0];
  const oldTrade = {
    id: 'legacy-trade-archived', strategyId: PreviousStrategyId,
    side: 'UP', windowStart: start, windowEnd: start + 300000, timeframe: '5m',
    shares: 100, initialShares: 100, cost: 50, initialCost: 50, entryPrice: 0.5,
    entryFees: 1.25, exitFees: 0, fees: 1.25, proceeds: 100, payout: 100,
    pnl: 48.75, feeRate: 0, feeExponent: 1, openedAt: start + 1000,
    closedAt: now - 1000, status: 'TAKE_PROFIT',
  };
  const openPosition = {
    id: 'legacy-open-position',
    strategyId: PreviousStrategyId,
    side: 'DOWN',
    initialShares: 10,
    shares: 10,
    cost: 4,
    initialCost: 4,
    entryPrice: 0.4,
    entryFees: 0,
    proceeds: 0,
  };
  fs.writeFileSync(file, JSON.stringify({
    strategyId: oldTrade.strategyId,
    historyResetRequestId: Bot.RESET_REQUEST_ID,
    ledgerReset: { at: 1234, initialCapital: 5000 },
    accounts: { '5m': { initialCapital: 5000, cash: 5044.75,
      positions: [openPosition], history: [oldTrade], equityCurve: [] } },
  }));

  let resetAt = null;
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
    assert.match(state.strategy.name, /momentum-to-beat fresh-trigger/i);
    assert.match(state.strategy.entryRule, /from the moment the five-minute window opens/i);
    assert.match(state.strategy.entryRule, /five-second BTCUSDT velocity only for momentum/i);
    assert.match(state.strategy.entryRule, /trailing 15-second average-movement buffer/i);
    assert.match(state.strategy.entryRule, /at least 55% conservative estimated chance/i);
    assert.match(state.strategy.execution, /visible asks through \$0\.99/i);
    assert.equal(state.strategy.liveTradingEnabled, false);
    assert.equal(state.strategy.startingCapital, 20_000);
    assert.equal(state.strategy.maxEntriesPerWindow, 20);
    assert.equal(state.strategy.maxTriggerFiresPerSidePerWindow, 10);
    assert.equal(state.model.type, 'Unvalidated BTC tick-momentum projection against Polymarket price-to-beat');
    assert.equal(state.feed.btcPriceFeed, 'BINANCE_SPOT_MOVEMENT_PROXY');
    assert.equal(state.accounts['5m'].cash, 20_000);
    assert.equal(state.accounts['5m'].initialCapital, 20_000);
    assert.equal(state.accounts['5m'].history.length, 0);
    assert.equal(state.accounts['5m'].positions.length, 0);
    assert.equal(state.historyResetRequestId, Bot.RESET_REQUEST_ID);
    if (run === 0) resetAt = state.ledgerReset.at;
    assert.equal(state.ledgerReset.at, resetAt);
    assert.equal(state.ledgerReset.archivedClosed, 1);
    assert.equal(state.ledgerReset.archivedOpen, 1);
    assert.equal(state.ledgerReset.fromStrategyId, PreviousStrategyId);
    const archives = fs.readdirSync(dir).filter(name => name.includes('.archive-'));
    assert.equal(archives.length, 1);
    const archivedLedger = JSON.parse(fs.readFileSync(path.join(dir, archives[0]), 'utf8'));
    assert.equal(archivedLedger.accounts['5m'].history[0].id, 'legacy-trade-archived');
    assert.equal(archivedLedger.accounts['5m'].positions[0].id, 'legacy-open-position');
    assert.equal(JSON.parse(fs.readFileSync(file)).strategyId, state.strategy.id);
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
