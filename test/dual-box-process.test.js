'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
test('real process archives the prior ledger, resets it, and restores the EMA reset marker', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prewindow-ladder-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const now = Date.now(), start = Math.floor(now / 900000) * 900000;
  const Bot = require('../macd-ema-15m-bot');
  const oldTrade = {
    id: 'trade-to-clear', strategyId: Bot.STRATEGY.id,
    side: 'UP', windowStart: start - 900000, windowEnd: start, timeframe: '5m',
    shares: 5, initialShares: 5, cost: 3.3, initialCost: 3.3, entryPrice: 0.66,
    entryFees: 0, exitFees: 0, fees: 0, proceeds: 0, payout: 0,
    pnl: -3.3, feeRate: 0, feeExponent: 1, openedAt: start - 299000,
    closedAt: start - 1000, status: 'RESOLVED',
  };
  fs.writeFileSync(`${file}.archive-old-history.json`, JSON.stringify({ old: true }));
  fs.writeFileSync(file, JSON.stringify({
    strategyId: Bot.PREVIOUS_STRATEGY_IDS[0],
    historyResetRequestId: 'invented-btc5m-window-band-martingale-reversed-reset-20261224-v1',
    ledgerReset: { at: 1234, requestId: 'invented-btc5m-window-band-martingale-reversed-reset-20261224-v1',
      initialCapital: 20_000, permanentlyCleared: true },
    accounts: { '5m': { initialCapital: 20_000, cash: 19_996.7,
      positions: [{ ...oldTrade, id: 'open-position', status: 'OPEN' }],
      history: Array.from({ length: 987 }, (_, index) => ({ ...oldTrade, id: `old-${index}` })),
      equityCurve: [] } },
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
    assert.match(state.strategy.name, /15m.*9\/21 EMA crossover/i);
    assert.match(state.strategy.entryRule, /exactly 300 shares/i);
    assert.match(state.strategy.entryRule, /first 120 seconds/i);
    assert.match(state.strategy.entryRule, /signaled side best ask is at or below \$0\.35/i);
    assert.match(state.strategy.entryRule, /every consumed ask level at or below \$0\.35/i);
    assert.match(state.strategy.entryRule, /buy exactly 300 shares on that same side/i);
    assert.match(state.strategy.entryRule, /later crossovers expire after 30 seconds/i);
    assert.match(state.strategy.exitRule, /after a crossover-triggered buy fully fills/i);
    assert.match(state.strategy.exitRule, /regardless of profit or loss/i);
    assert.equal(state.strategy.targetShares, 300);
    assert.equal(state.strategy.signalTriggerMaxAsk, 0.35);
    assert.equal(state.strategy.entryPriceCap, 0.35);
    assert.equal(state.strategy.initialEntryMaxPrice, 0.35);
    assert.equal(state.strategy.stopLossBid, 0.10);
    assert.equal(state.strategy.entryWindowStartsAfterSecondsElapsed, 120);
    assert.equal(state.strategy.entryDelaySeconds, 120);
    assert.equal(state.strategy.liveTradingEnabled, false);
    assert.equal(state.strategy.startingCapital, 10_000);
    assert.equal(state.strategy.fastEmaPeriod, 9);
    assert.equal(state.strategy.slowEmaPeriod, 21);
    assert.equal(state.strategy.timeframes[0], '15m');
    assert.equal(state.indicator.source, 'BINANCE_SPOT_1M');
    assert.equal(state.mode, 'PAPER');
    assert.equal(state.accounts['15m'].cash, 10_000);
    assert.equal(state.accounts['15m'].initialCapital, 10_000);
    assert.equal(state.accounts['15m'].history.length, 0);
    assert.equal(state.accounts['15m'].positions.length, 0);
    assert.equal(state.historyResetRequestId, Bot.RESET_REQUEST_ID);
    if (run === 0) resetAt = state.ledgerReset.at;
    assert.equal(state.ledgerReset.at, resetAt);
    assert.equal(state.ledgerReset.permanentlyCleared, false);
    assert.equal(state.ledgerReset.archivedClosed, 987);
    assert.equal(state.ledgerReset.archivedOpen, 1);
    assert.ok(state.ledgerReset.archiveFile);
    const archives = fs.readdirSync(dir).filter(name => name.includes('.archive-'));
    assert.equal(archives.length, 2);
    assert.ok(archives.some(name => name === state.ledgerReset.archiveFile));
    const saved = JSON.parse(fs.readFileSync(file));
    assert.equal(saved.strategyId, state.strategy.id);
    assert.equal(saved.historyResetRequestId, Bot.RESET_REQUEST_ID);
    assert.equal(saved.accounts['15m'].history.length, 0);
    assert.equal(saved.accounts['15m'].positions.length, 0);
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
