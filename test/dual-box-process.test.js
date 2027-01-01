'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const PreviousBot = require('../dip-recovery-15m-bot');
const Bot = require('../opposite-cheap-side-15m-bot');

test('real process archives the old 15-minute ledger and preserves the new strategy across restarts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opposite-cheap-side-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const now = Date.now();
  const start = Math.floor(now / PreviousBot.STRATEGY.windowDurationMs) * PreviousBot.STRATEGY.windowDurationMs;
  fs.writeFileSync(file, JSON.stringify({
    strategyId: PreviousBot.STRATEGY.id,
    historyResetRequestId: PreviousBot.RESET_REQUEST_ID,
    accounts: {
      '15m': {
        initialCapital: 10_000,
        cash: 9_547.80952,
        positions: [],
        history: [{ id: 'old', side: 'UP', pnl: -8, status: 'STOPPED', stopLossTriggeredAt: 1 }],
      },
    },
  }));

  let archiveFile = null;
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
    assert.equal(state.strategy.entryDelaySeconds, 540);
    assert.equal(state.strategy.entryIntervalSeconds, 45);
    assert.equal(state.strategy.entrySlotsPerWindow, 8);
    assert.equal(state.strategy.entryMinAsk, 0.20);
    assert.equal(state.strategy.entryMaxAsk, 0.40);
    assert.equal(state.strategy.maxFilledEntriesPerWindow, 3);
    assert.equal(state.strategy.liveTradingEnabled, false);
    assert.equal(state.accounts['15m'].cash, 10_000);
    assert.equal(state.accounts['15m'].history.length, 0);
    assert.equal(state.accounts['15m'].positions.length, 0);
    assert.equal(state.historyResetRequestId, Bot.RESET_REQUEST_ID);
    assert.equal(state.ledgerReset.archivedClosed, 1);
    if (run === 0) archiveFile = state.ledgerReset.archiveFile;
    assert.ok(fs.existsSync(path.join(dir, archiveFile)));
    assert.equal(state.ledgerReset.archiveFile, archiveFile);
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
