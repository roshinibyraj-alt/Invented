'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { extractFeatures } = require('../directional-engine');

const GAMMA = 'https://gamma-api.polymarket.com';
const BINANCE = 'https://data-api.binance.vision';
const WINDOW_MS = 300000;
const MINUTE_MS = 60000;

function argument(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
}

async function getJson(url, retries = 3) {
  let error;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(12000),
        headers: { Accept: 'application/json', 'User-Agent': 'invented-btc5m-direction-backfill' } });
      if (!response.ok) throw new Error(`${new URL(url).host} returned HTTP ${response.status}`);
      return await response.json();
    } catch (e) {
      error = e;
      if (attempt < retries) await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt)));
    }
  }
  throw error;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

function parseArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { return JSON.parse(value); } catch (_) { return []; }
}

async function fetchMarkets(starts) {
  const chunks = [];
  for (let i = 0; i < starts.length; i += 100) chunks.push(starts.slice(i, i + 100));
  const pages = await mapLimit(chunks, 5, async batch => {
    const params = new URLSearchParams({ closed: 'true', limit: String(batch.length) });
    for (const start of batch) params.append('slug', `btc-updown-5m-${Math.floor(start / 1000)}`);
    const result = await getJson(`${GAMMA}/markets?${params}`);
    return Array.isArray(result) ? result : result.markets || [];
  });
  return pages.flat();
}

async function fetchBinance(start, end) {
  const first = Math.floor(start / MINUTE_MS) * MINUTE_MS;
  const chunks = [];
  for (let cursor = first; cursor < end; cursor += 1000 * MINUTE_MS) {
    chunks.push({ startTime: cursor, endTime: Math.min(end - 1, cursor + 1000 * MINUTE_MS - 1) });
  }
  const pages = await mapLimit(chunks, 4, async chunk => {
    const params = new URLSearchParams({ symbol: 'BTCUSDT', interval: '1m',
      startTime: String(chunk.startTime), endTime: String(chunk.endTime), limit: '1000' });
    const rows = await getJson(`${BINANCE}/api/v3/klines?${params}`);
    if (!Array.isArray(rows)) throw new Error('Binance returned an invalid candle response.');
    return rows.filter(row => Array.isArray(row) && Number(row[6]) < end)
      .map(row => ({ at: Number(row[6]), price: Number(row[4]) }))
      .filter(row => Number.isFinite(row.at) && Number.isFinite(row.price) && row.price > 0);
  });
  return [...new Map(pages.flat().map(row => [row.at, row])).values()].sort((a, b) => a.at - b.at);
}

function resolvedLabel(market) {
  const outcomes = parseArray(market.outcomes).map(x => String(
    typeof x === 'string' ? x : x?.name || x?.label || '').toLowerCase());
  const prices = parseArray(market.outcomePrices ?? market.outcome_prices).map(Number);
  if (outcomes.length !== prices.length || prices.some(x => !Number.isFinite(x))) return null;
  const winners = prices.map((price, i) => price >= .999 ? i : -1).filter(i => i >= 0);
  if (winners.length !== 1) return null;
  if (outcomes[winners[0]] === 'up' || outcomes[winners[0]] === 'yes') return { label: 1, winner: 'UP' };
  if (outcomes[winners[0]] === 'down' || outcomes[winners[0]] === 'no') return { label: 0, winner: 'DOWN' };
  return null;
}

async function main() {
  const days = Number(argument('days', '30'));
  const output = path.resolve(argument('out', 'data/directional-history.jsonl'));
  if (!Number.isInteger(days) || days < 1 || days > 60) {
    throw new Error('--days must be an integer between 1 and 60.');
  }
  const now = Date.now();
  // Leave three full windows at the live edge so Gamma has time to resolve them.
  const end = Math.floor(now / WINDOW_MS) * WINDOW_MS - 3 * WINDOW_MS;
  const start = end - days * 86400000;
  const starts = [];
  for (let at = start; at < end; at += WINDOW_MS) starts.push(at);

  const [markets, candles] = await Promise.all([
    fetchMarkets(starts),
    fetchBinance(start - 10 * MINUTE_MS, end),
  ]);
  const bySlug = new Map(markets.map(market => [market.slug, market]));
  const events = [], stats = { requestedWindows: starts.length, returnedMarkets: markets.length,
    resolvedBtcMarkets: 0, sampleRows: 0, missingMarket: 0, missingMetadata: 0, missingFeatures: 0 };
  for (const windowStart of starts) {
    const slug = `btc-updown-5m-${Math.floor(windowStart / 1000)}`;
    const market = bySlug.get(slug);
    if (!market) { stats.missingMarket++; continue; }
    if (market.closed !== true && market.closed !== 'true') continue;
    if (market.cryptoMarketConfig?.asset !== 'btc' || market.cryptoMarketConfig?.duration !== '5m') continue;
    const resolution = resolvedLabel(market);
    const event = Array.isArray(market.events) ? market.events.find(row => row.eventMetadata) : null;
    const beatPrice = Number(event?.eventMetadata?.priceToBeat);
    if (!resolution || !Number.isFinite(beatPrice) || beatPrice <= 0) {
      stats.missingMetadata++; continue;
    }
    stats.resolvedBtcMarkets++;
    const marketId = String(market.id || slug);
    const windowEnd = windowStart + WINDOW_MS;
    for (const elapsedSeconds of [60, 120, 180, 240]) {
      const at = windowStart + elapsedSeconds * 1000;
      const features = extractFeatures({ now: at, end: windowEnd, beatPrice,
        binance: candles, maxAgeMs: 61000 });
      if (!features) { stats.missingFeatures++; continue; }
      events.push({ type: 'snapshot', key: `${marketId}:${Math.floor(at / 30000)}`,
        marketId, windowStart, windowEnd, at, features });
      stats.sampleRows++;
    }
    events.push({ type: 'outcome', marketId, windowStart, label: resolution.label,
      winner: resolution.winner, at: windowEnd });
  }
  if (!events.length) throw new Error('No resolved BTC 5-minute samples were available for the selected period.');
  await fs.mkdir(path.dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${events.map(row => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
  await fs.rename(temporary, output);
  console.log(JSON.stringify({ output, period: { start, end }, days, marketRows: stats, candleRows: candles.length,
    source: 'Resolved Gamma outcomes and one-minute Binance closes; snapshots use only data available at each timestamp.',
    limitation: 'No historical Polymarket bid/ask depth is reconstructed; prediction scores do not establish executable P&L.' }, null, 2));
}

main().catch(error => { console.error(`Backfill failed: ${error.message}`); process.exitCode = 1; });
