'use strict';

const fs = require('node:fs');
const path = require('node:path');

class DirectionalDatasetStore {
  constructor(filePath = null) {
    this.filePath = filePath || null;
    this.snapshotKeys = new Set();
    this.outcomes = new Map();
    this.pending = new Map();
    this.ready = this.load();
  }

  async load() {
    if (!this.filePath) return;
    let text;
    try { text = await fs.promises.readFile(this.filePath, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch (_) { continue; }
      if (row.type === 'snapshot' && Number.isFinite(row.windowStart)) {
        this.snapshotKeys.add(row.key || `${row.marketId}:${Math.floor(row.at / 30000)}`);
        this.pending.set(String(row.windowStart), {
          marketId: String(row.marketId), windowStart: row.windowStart, windowEnd: row.windowEnd,
        });
      } else if (row.type === 'outcome' && Number.isFinite(row.windowStart)
        && (row.label === 0 || row.label === 1)) {
        this.outcomes.set(String(row.windowStart), row);
        this.pending.delete(String(row.windowStart));
      }
    }
  }

  async append(row) {
    if (!this.filePath) return;
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.promises.appendFile(this.filePath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }

  async recordSnapshot({ marketId, windowStart, windowEnd, at, features }) {
    await this.ready;
    if (!this.filePath || !marketId || !Number.isFinite(windowStart)
      || !Number.isFinite(windowEnd) || !Number.isFinite(at) || !features) return false;
    const key = `${marketId}:${Math.floor(at / 30000)}`;
    if (this.snapshotKeys.has(key)) return false;
    const row = { type: 'snapshot', key, marketId: String(marketId), windowStart, windowEnd, at, features };
    await this.append(row);
    this.snapshotKeys.add(key);
    this.pending.set(String(windowStart), { marketId: String(marketId), windowStart, windowEnd });
    return true;
  }

  async recordOutcome({ marketId, windowStart, label, winner, at }) {
    await this.ready;
    if (!this.filePath || !Number.isFinite(windowStart) || ![0, 1].includes(label)) return false;
    const key = String(windowStart);
    if (this.outcomes.has(key)) return false;
    const row = { type: 'outcome', marketId: String(marketId), windowStart, label, winner, at };
    await this.append(row);
    this.outcomes.set(key, row);
    this.pending.delete(key);
    return true;
  }

  async pendingMarkets(now) {
    await this.ready;
    return [...this.pending.values()].filter(row => Number.isFinite(row.windowEnd) && row.windowEnd <= now);
  }
}

async function readResolvedSamples(filePath) {
  const text = await fs.promises.readFile(filePath, 'utf8');
  const snapshots = [], outcomes = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; }
    if (row.type === 'snapshot' && row.features) snapshots.push(row);
    if (row.type === 'outcome' && (row.label === 0 || row.label === 1))
      outcomes.set(String(row.windowStart), row);
  }
  const samples = snapshots.flatMap(snapshot => {
    const result = outcomes.get(String(snapshot.windowStart));
    return result ? [{ windowStart: snapshot.windowStart, at: snapshot.at,
      features: snapshot.features, label: result.label }] : [];
  });
  return { samples, snapshotCount: snapshots.length, resolvedWindows: outcomes.size };
}

module.exports = { DirectionalDatasetStore, readResolvedSamples };
