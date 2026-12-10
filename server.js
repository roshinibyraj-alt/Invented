'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'price-recovery-dashboard.html'));
const PAIRED_HTML = fs.readFileSync(path.join(__dirname, 'public', 'paired-dashboard.html'));
function hasValidBearerToken(req, expectedToken) {
  const header = req.headers.authorization || '';
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!expectedToken || !match) return false;
  const supplied = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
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
    if (pathname === '/api/state' || pathname === '/api/strategy/state') {
      const body = JSON.stringify(bot.snapshot());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(INDEX_HTML);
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
