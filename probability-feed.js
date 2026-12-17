'use strict';
const { probabilityModel } = require('./probability-model');

class ProbabilityFeed {
  constructor({
    now = Date.now,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    apiKey = process.env.POLYMARKET_CLOB_API_KEY,
    secret = process.env.POLYMARKET_CLOB_SECRET,
    passphrase = process.env.POLYMARKET_CLOB_PASSPHRASE,
    chainlinkApiKey = process.env.POLYMARKET_CHAINLINK_API_KEY,
  } = {}) {
    this.now = now; this.fetch = fetchImpl; this.WebSocket = WebSocketImpl;
    this.requireCredentials = true;
    this.credentials = { apiKey, secret, passphrase, chainlinkApiKey };
    this.hasCredentials = Object.values(this.credentials).every(value => typeof value === 'string' && value.length > 0);
    this.binance = []; this.chainlink = []; this.reference = null;
    this.socket = null; this.closed = true; this.nextHistory = 0; this.nextReference = 0;
    this.historyError = null; this.referenceError = null; this.socketError = null;
    this.socketStatus = 'WAITING';
    this.authenticated = false; this.subscribed = false;
    this.authRid = 'btc-price-auth'; this.subscribeRid = 'btc-price-subscribe';
    this.lastMessageAt = null;
  }
  async json(url) {
    const r = await this.fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'Accept': 'application/json' } });
    if (!r.ok) throw new Error(`${new URL(url).hostname}: HTTP ${r.status}`);
    return r.json();
  }
  ingest(message) {
    const p = message?.payload;
    const polyBolt = message?.channel === 'price.crypto';
    const legacy = ['crypto_prices_chainlink', 'crypto_prices'].includes(message?.topic);
    if (!p || (!polyBolt && !legacy)) return;
    const symbol = String(p.symbol || '').toLowerCase();
    const source = String(p.source || '').toLowerCase();
    if ((symbol && !['btcusd', 'btc/usd'].includes(symbol))
      || (polyBolt && source !== 'chainlink')
      || (legacy && symbol !== 'btc/usd')
      || (legacy && message.topic === 'crypto_prices' && message.type !== 'subscribe')) return;
    const points = Array.isArray(p.data) ? p.data : [p];
    const map = new Map(this.chainlink.map(x => [x.at, x]));
    for (const row of points) {
      let at = Number(row.timestamp ?? message.ts ?? message.timestamp);
      if (at > 0 && at < 1e12) at *= 1000;
      const price = Number(row.full_accuracy_value ?? row.value);
      if (Number.isFinite(at) && at <= this.now() && at >= this.now() - 900000
        && Number.isFinite(price) && price > 0) map.set(at, { at, price });
    }
    this.chainlink = [...map.values()].filter(x => x.at >= this.now() - 900000).sort((a, b) => a.at - b.at);
    if (this.chainlink.length) {
      this.socketError = null;
      this.socketStatus = 'READY';
    }
  }
  start() {
    this.closed = false;
    if (!this.hasCredentials) {
      this.socketStatus = 'AUTH_REQUIRED';
      this.socketError = 'PolyBolt requires Polymarket CLOB API credentials and a Chainlink Data Streams API key in Railway.';
      return;
    }
    this.connect();
  }
  connect() {
    if (this.closed) return;
    this.socketStatus = 'CONNECTING';
    let ws;
    try { ws = this.socket = new this.WebSocket('wss://ws-live-v2.polymarket.com/ws'); }
    catch (e) { this.socketError = e.message; this.retry(); return; }
    const heartbeat = () => {
      if (ws.readyState === 1 && this.now() - (this.lastMessageAt || this.connectedAt || this.now()) > 20000) ws.close();
    };
    ws.addEventListener('open', () => {
      if (this.closed || ws !== this.socket) return;
      this.socketStatus = 'CONNECTED';
      this.connectedAt = this.now();
      this.authenticated = false;
      this.subscribed = false;
      ws.send(JSON.stringify({
        op: 'auth',
        rid: this.authRid,
        auth: {
          apiKey: this.credentials.apiKey,
          secret: this.credentials.secret,
          passphrase: this.credentials.passphrase,
        },
        chainlink_api_key: this.credentials.chainlinkApiKey,
      }));
      clearInterval(this.ping); this.ping = setInterval(heartbeat, 5000); this.ping.unref?.();
    });
    ws.addEventListener('message', e => {
      if (this.closed || ws !== this.socket) return;
      try { this.onMessage(JSON.parse(String(e.data)), ws); } catch (_) { /* ignore non-JSON heartbeat frames */ }
    });
    ws.addEventListener('error', () => { this.socketError = 'Chainlink WebSocket connection error'; });
    ws.addEventListener('close', () => {
      if (ws !== this.socket) return;
      clearInterval(this.ping); this.socketStatus = 'DISCONNECTED'; this.authenticated = false;
      this.subscribed = false; this.retry();
    });
  }
  onMessage(message, ws = this.socket) {
    this.lastMessageAt = this.now();
    if (message?.op === 'authed' && message.rid === this.authRid) {
      this.authenticated = true;
      this.socketStatus = 'AUTHENTICATED';
      ws?.send(JSON.stringify({
        op: 'subscribe',
        rid: this.subscribeRid,
        subscriptions: [{
          channel: 'price.crypto',
          filter: { symbol: 'btcusd', provider: 'chainlink' },
        }],
      }));
      return;
    }
    if (message?.op === 'subscribed' && message.rid === this.subscribeRid) {
      if (message.provider !== 'chainlink') {
        this.socketError = 'PolyBolt did not confirm the Chainlink price provider; refusing a different provider.';
        this.socketStatus = 'PROVIDER_MISMATCH';
        return;
      }
      this.subscribed = true;
      this.socketStatus = 'SUBSCRIBED';
      return;
    }
    if (message?.op === 'error') {
      const code = String(message.code || 'unknown');
      this.socketError = `PolyBolt rejected the price subscription (${code}).`;
      this.socketStatus = code === 'auth_required' || code === 'auth_invalid' || code === 'chainlink_key_required'
        ? 'AUTH_ERROR' : 'SUBSCRIPTION_ERROR';
      return;
    }
    if (message?.channel === 'price.crypto' && this.subscribed) this.ingest(message);
  }
  retry() {
    if (this.closed) return;
    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(() => this.connect(), 2000); this.reconnect.unref?.();
  }
  stop() {
    this.closed = true; clearTimeout(this.reconnect); clearInterval(this.ping);
    this.socket?.close(); this.socket = null;
  }
  async refreshHistory() {
    if (this.requireCredentials && !this.hasCredentials) return;
    const now = this.now();
    if (now < this.nextHistory) return;
    this.nextHistory = now + 5000;
    try {
      const warm = this.binance.length >= 540 && now - this.binance.at(-1).at < 10000;
      const rows = await this.json('https://data-api.binance.vision/api/v3/klines?'
        + new URLSearchParams({ symbol: 'BTCUSDT', interval: '1s', endTime: String(now - 1), limit: warm ? '15' : '650' }));
      if (!Array.isArray(rows)) throw new Error('Invalid Binance one-second history response.');
      const updates = rows.filter(r => Number(r[6]) < this.now()).map(r => ({
        at: Number(r[6]), price: Number(r[4]),
      })).filter(p => Number.isFinite(p.price) && p.price > 0);
      this.binance = [...new Map([...this.binance, ...updates].map(p => [p.at, p])).values()]
        .filter(p => p.at >= this.now() - 650000).sort((a, b) => a.at - b.at);
      this.historyError = null;
    } catch (e) { this.historyError = e.message; }
  }
  async refreshReference(market) {
    if (!market || this.reference?.start === market.start || this.now() < this.nextReference) return;
    this.nextReference = this.now() + 10000;
    try {
      const description = String(market.raw?.description || '');
      if (!/chainlink/i.test(description) || !/TWAP|time.weighted/i.test(description)
        || !/60s/i.test(String(market.raw?.resolutionSource || '')))
        throw new Error('Unsupported settlement rules: expected Chainlink 60-second TWAP.');
      const result = await this.json('https://polymarket.com/api/crypto/crypto-price?'
        + new URLSearchParams({ symbol: 'BTC', eventStartTime: new Date(market.start).toISOString(),
          variant: 'fiveminute', endDate: new Date(market.end).toISOString() }));
      if (!Number.isFinite(result.openPrice) || result.openPrice <= 0
        || !Number.isFinite(result.timestamp) || result.timestamp < market.start || result.timestamp > this.now() + 1000)
        throw new Error('Missing or mismatched official opening reference.');
      this.reference = { start: market.start, price: result.openPrice, at: this.now(),
        source: 'Polymarket crypto-price opening reference / Chainlink TWAP rules' };
      this.referenceError = null;
    } catch (e) { this.referenceError = e.message; }
  }
  evaluate(market) {
    if (this.requireCredentials && !this.hasCredentials) {
      return { status: 'WAITING',
        reason: 'The time-value model needs Polymarket CLOB API credentials and a Chainlink Data Streams API key configured in Railway.' };
    }
    return probabilityModel({ now: this.now(), end: market.end,
      beatPrice: this.reference?.start === market.start ? this.reference.price : null,
      binance: this.binance, chainlink: this.chainlink });
  }
  snapshot() {
    return { chainlink: { status: this.socketStatus, latest: this.chainlink.at(-1) || null,
      error: this.socketError, authenticated: this.authenticated, subscribed: this.subscribed },
      binance: { samples: this.binance.length, latest: this.binance.at(-1) || null, error: this.historyError },
      reference: this.reference, referenceError: this.referenceError };
  }
}
module.exports = ProbabilityFeed;
