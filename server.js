'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PAIRED_HTML = fs.readFileSync(path.join(__dirname, 'public', 'btc-prewindow-ladder-dashboard.html'));
function hasValidBearerToken(req, expectedToken) {
  const header = req.headers.authorization || '';
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!expectedToken || !match) return false;
  const supplied = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function compactEquityCurve(points, maxPoints = 400) {
  const valid = (Array.isArray(points) ? points : [])
    .filter(point => point && Number.isFinite(Number(point.at)) && Number.isFinite(Number(point.equity)))
    .map(point => ({ at: Number(point.at), equity: Number(point.equity) }));
  if (valid.length <= maxPoints) return valid;

  const bucketCount = Math.floor((maxPoints - 2) / 2);
  const bucketSize = (valid.length - 2) / bucketCount;
  const result = [valid[0]];
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = 1 + Math.floor(bucket * bucketSize);
    const end = Math.min(valid.length - 1, 1 + Math.floor((bucket + 1) * bucketSize));
    let minimumIndex = start;
    let maximumIndex = start;
    for (let index = start + 1; index < end; index += 1) {
      if (valid[index].equity < valid[minimumIndex].equity) minimumIndex = index;
      if (valid[index].equity > valid[maximumIndex].equity) maximumIndex = index;
    }
    const extrema = minimumIndex === maximumIndex
      ? [minimumIndex]
      : [minimumIndex, maximumIndex].sort((left, right) => left - right);
    for (const index of extrema) {
      if (result[result.length - 1] !== valid[index]) result.push(valid[index]);
    }
  }
  result.push(valid[valid.length - 1]);
  return result;
}

function pick(source, fields) {
  const selected = {};
  if (!source || typeof source !== 'object') return selected;
  for (const field of fields) {
    if (source[field] !== undefined) selected[field] = source[field];
  }
  return selected;
}

function compactDashboardState(state) {
  const sourceAccount = state.accounts?.['5m'] || state.account || {};
  const compactAccount = {
    ...pick(sourceAccount, [
      'initialCapital', 'cash', 'settledBalance', 'realizedPnl', 'equity',
      'knownPositionValue', 'valuationComplete', 'unrealizedPnl', 'fees',
      'wins', 'losses', 'totalClosed', 'reservedCash', 'availableCash',
      'activeOrders',
    ]),
    positions: (sourceAccount.positions || []).map(position => pick(position, [
      'id', 'side', 'rungId', 'shares', 'entryPrice', 'cost', 'unrealizedPnl',
      'status', 'windowStart',
    ])),
    history: (sourceAccount.history || []).slice(0, 12).map(trade => pick(trade, [
      'id', 'side', 'rungId', 'status', 'pnl', 'initialShares', 'shares',
      'entryPrice', 'winner', 'closedAt',
    ])),
    equityCurve: compactEquityCurve(sourceAccount.equityCurve),
  };

  const sourceWindow = state.currentWindow || {};
  const sourceBuzzer = sourceWindow.buzzer || {};
  const sourceMetrics = sourceBuzzer.metrics || {};
  const compactBuzzer = {
    ...pick(sourceBuzzer, [
      'status', 'reason', 'activatedAt', 'referenceDistanceUsd',
    ]),
    spotReference: pick(sourceBuzzer.spotReference, ['price', 'at', 'source']),
    metrics: {
      measured: pick(sourceMetrics.measured, ['range', 'volume']),
      rangeThreshold: sourceMetrics.rangeThreshold,
      volumeThreshold: sourceMetrics.volumeThreshold,
    },
  };
  const compactQuotes = {};
  for (const side of ['UP', 'DOWN']) {
    const quote = sourceWindow.quotes?.[side];
    if (!quote) continue;
    compactQuotes[side] = {
      ...pick(quote, ['bestBid', 'bestAsk']),
      lastTrade: pick(quote.lastTrade, ['price', 'at']),
    };
  }
  const compactOrders = (sourceWindow.orders || []).map(order => pick(order, [
    'id', 'side', 'rungId', 'status', 'requestedShares', 'filledShares',
    'limitPrice', 'averageFillPrice', 'fees', 'reason',
  ]));

  return {
    now: state.now,
    mode: state.mode,
    strategy: pick(state.strategy, ['id', 'name', 'warning']),
    status: state.status,
    lastError: state.lastError || null,
    accounts: { '5m': compactAccount },
    currentWindow: {
      title: sourceWindow.title,
      secondsRemaining: sourceWindow.secondsRemaining,
      entryStatus: sourceWindow.entryStatus,
      status: sourceWindow.status,
      decision: pick(sourceWindow.decision, ['reason']),
      buzzer: compactBuzzer,
      quotes: compactQuotes,
      orders: compactOrders,
    },
    events: (state.events || []).slice(0, 8).map(event => pick(event, ['at', 'message', 'type'])),
    persistence: pick(state.persistence, ['enabled', 'lastSavedAt', 'error']),
    orderSummary: pick(state.orderSummary, ['active', 'reservedCash']),
    marketStream: pick(state.marketStream, ['status']),
    btcSpot: pick(state.btcSpot, ['source', 'status', 'price', 'at', 'ageMs', 'error']),
  };
}

function startServer(bot, port, options = {}) {
  const historyExportToken = options.historyExportToken ?? process.env.PAPER_HISTORY_EXPORT_TOKEN ?? '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    if (pathname === '/api/admin/history-export') {
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        res.end('method not allowed');
        return;
      }
      if (!historyExportToken) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'history_export_disabled' }));
        return;
      }
      if (!hasValidBearerToken(req, historyExportToken)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      const offsetText = url.searchParams.get('offset') ?? '0';
      const limitText = url.searchParams.get('limit') ?? '500';
      if (!/^\d+$/.test(offsetText) || !/^\d+$/.test(limitText)) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_pagination' }));
        return;
      }
      const offset = Number(offsetText);
      const limit = Number(limitText);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_pagination' }));
        return;
      }

      const exportData = bot.exportPaperHistory({ offset, limit });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, max-age=0',
        'Content-Disposition': `attachment; filename="paper-history-${offset}.json"`,
        'Pragma': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(exportData));
      return;
    }
    if (pathname === '/api/healthz') {
      const state = bot.snapshot();
      const healthy = state.status !== 'blocked_or_error' && state.status !== 'ERROR';
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: healthy, mode: state.mode, status: state.status,
        modelStatus: state.model?.status, now: state.now }));
      return;
    }
    if (pathname === '/api/dashboard-state') {
      const body = JSON.stringify(compactDashboardState(bot.snapshot()));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (pathname === '/api/state' || pathname === '/api/strategy/state') {
      const body = JSON.stringify(bot.snapshot());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PAIRED_HTML);
      return;
    }
    if (pathname === '/paired' || pathname === '/paired-dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PAIRED_HTML);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  server.listen(port, () => {
    console.log(`[dashboard] listening on :${port}`);
  });
  return server;
}

module.exports = startServer;
module.exports.compactDashboardState = compactDashboardState;
