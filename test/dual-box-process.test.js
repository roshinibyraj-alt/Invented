'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
test('real process archives old history, resets once, and restores the new ledger on restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prewindow-ladder-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const now = Date.now(), start = Math.floor(now / 300000) * 300000 - 300000;
  const oldTrade = {
    id: 'legacy-trade-preserved', strategyId: 'invented-btc5m-wick-reclaim-opposite-v2',
    side: 'UP', windowStart: start, windowEnd: start + 300000, timeframe: '5m',
    shares: 100, initialShares: 100, cost: 50, initialCost: 50, entryPrice: 0.5,
    entryFees: 1.25, exitFees: 0, fees: 1.25, proceeds: 100, payout: 100,
    pnl: 48.75, feeRate: 0, feeExponent: 1, openedAt: start + 1000,
    closedAt: now - 1000, status: 'TAKE_PROFIT',
  };
  fs.writeFileSync(file, JSON.stringify({
    strategyId: oldTrade.strategyId,
    ledgerReset: { at: 1234 },
    accounts: { '5m': { initialCapital: 1500, cash: 1548.75,
      positions: [], history: [oldTrade], equityCurve: [] } },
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
    const Bot = require('../btc-prewindow-ladder-bot');
    assert.equal(state.strategy.id, Bot.STRATEGY.id);
    assert.equal(state.strategy.signalTimeframe, 'Target market’s final 10 seconds, frozen when its final second begins');
    assert.equal(state.strategy.targetShares, 300);
    assert.equal(state.strategy.stopLossBid, undefined);
    assert.match(state.strategy.exits, /No stop-loss, take-profit/i);
    assert.equal(state.strategy.liveTradingEnabled, false);
    assert.match(state.strategy.signalRule, /upcoming market’s own UP and DOWN last trades/i);
    assert.match(state.strategy.entryRule, /final second before the target market opens/i);
    assert.match(state.strategy.buyExecution, /taker sweep/i);
    assert.match(state.strategy.fees, /variable taker fees/i);
    assert.equal(state.accounts['5m'].cash, 5000);
    assert.equal(state.accounts['5m'].initialCapital, 5000);
    assert.equal(state.accounts['5m'].totalClosed, 0);
    assert.equal(state.accounts['5m'].history.length, 0);
    assert.equal(state.accounts['5m'].positions.length, 0);
    assert.equal(state.historyResetRequestId, Bot.RESET_REQUEST_ID);
    assert.equal(state.ledgerReset.archivedClosed, 1);
    assert.match(state.ledgerReset.archiveFile, /archive-/);
    if (run === 0) resetAt = state.ledgerReset.at;
    assert.equal(state.ledgerReset.at, resetAt);
    if (run === 0) {
      assert.equal(fs.readdirSync(dir).filter(name => name.includes('.archive-')).length, 1);
    } else {
      assert.equal(fs.readdirSync(dir).filter(name => name.includes('.archive-')).length, 1);
    }
    assert.equal(JSON.parse(fs.readFileSync(file)).strategyId, state.strategy.id);
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
