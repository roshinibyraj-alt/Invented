'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const Bot = require('../dip-recovery-15m-bot');

test('real process migrates the active 15-minute ledger and preserves it across restarts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dip-recovery-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const now = Date.now();
  const start = Math.floor(now / Bot.STRATEGY.windowDurationMs) * Bot.STRATEGY.windowDurationMs;
  const legacyPosition = {
    id: 'legacy-open',
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    side: 'DOWN',
    windowStart: start,
    windowEnd: start + Bot.STRATEGY.windowDurationMs,
    timeframe: '15m',
    shares: 300,
    initialShares: 300,
    cost: 250,
    initialCost: 250,
    entryPrice: 0.8333,
    entryFees: 1,
    exitFees: 0,
    fees: 1,
    proceeds: 0,
    payout: 0,
    feeRate: 0.02,
    feeExponent: 1,
    stopLossBid: 0.50,
    openedAt: now - 10_000,
    status: 'OPEN',
  };
  const priorHistory = Array.from({ length: 14 }, (_, index) => ({
    id: `legacy-${index}`,
    side: index % 2 ? 'UP' : 'DOWN',
    windowStart: start - (index + 1) * Bot.STRATEGY.windowDurationMs,
    windowEnd: start - index * Bot.STRATEGY.windowDurationMs,
    timeframe: '15m',
    shares: 100,
    initialShares: 100,
    cost: 50,
    entryPrice: 0.5,
    entryFees: 0,
    exitFees: 0,
    fees: 0,
    pnl: index % 2 ? -5 : 7,
    status: 'RESOLVED',
  }));
  fs.writeFileSync(file, JSON.stringify({
    strategyId: Bot.PREVIOUS_STRATEGY_ID,
    historyResetRequestId: Bot.RESET_REQUEST_ID,
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 9_644.72872,
        positions: [legacyPosition],
        history: priorHistory,
        equityCurve: [{ at: now - 1000, equity: 9_700 }],
      },
    },
    events: [{ at: now - 5000, message: 'prior strategy event' }],
  }));

  let archiveAtMigration = null;
  for (let run = 0; run < 2; run += 1) {
    const portServer = net.createServer();
    await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
    const port = portServer.address().port;
    await new Promise(resolve => portServer.close(resolve));
    const child = spawn(process.execPath, ['index.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        PAPER_LEDGER_PATH: file,
        LIVE_TRADING: 'false',
      },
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
    assert.match(state.strategy.name, /15m.*dip-recovery resting limit/i);
    assert.equal(state.strategy.entryDelaySeconds, 30);
    assert.equal(state.strategy.dipThreshold, 0.40);
    assert.equal(state.strategy.recoveryTriggerAsk, 0.70);
    assert.equal(state.strategy.limitBuyPrice, 0.50);
    assert.equal(state.strategy.sharesPerEntry, 300);
    assert.equal(state.strategy.maxEntriesPerSide, 1);
    assert.equal(state.strategy.maxEntriesPerWindow, 2);
    assert.equal(state.strategy.stopLossBestBid, 0.20);
    assert.match(state.strategy.entryRule, /one UP and one DOWN/i);
    assert.match(state.strategy.exitRule, /best bid at or below \$0.20/i);
    assert.equal(state.strategy.liveTradingEnabled, false);
    assert.equal(state.strategy.timeframes[0], '15m');
    assert.equal(state.mode, 'PAPER');
    assert.equal(state.accounts['15m'].cash, 9_644.72872);
    assert.equal(state.accounts['15m'].initialCapital, 10_000);
    assert.equal(state.accounts['15m'].history.length, 14);
    assert.equal(state.accounts['15m'].positions.length, 1);
    assert.equal(state.accounts['15m'].positions[0].stopLossBid, 0.20);
    assert.equal(state.historyResetRequestId, Bot.RESET_REQUEST_ID);
    if (run === 0) {
      assert.equal(state.strategyMigration.preservedClosed, 14);
      assert.equal(state.strategyMigration.preservedOpen, 1);
      archiveAtMigration = state.strategyMigration.backupFile;
      assert.ok(archiveAtMigration);
      assert.ok(fs.existsSync(path.join(dir, archiveAtMigration)));
    } else {
      assert.equal(state.strategyMigration.backupFile, archiveAtMigration);
    }

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.strategyId, Bot.STRATEGY.id);
    assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
    assert.equal(saved.accounts['15m'].cash, 9_644.72872);
    assert.equal(saved.accounts['15m'].history.length, 14);
    assert.equal(saved.accounts['15m'].positions.length, 1);
    assert.equal(saved.accounts['15m'].positions[0].stopLossBid, 0.20);
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
