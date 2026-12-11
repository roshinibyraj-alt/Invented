'use strict';

const CANDLE_MS = 15 * 60 * 1000;
const FIVE_MINUTE_MS = 5 * 60 * 1000;
const STREAM_URL = 'wss://data-stream.binance.vision/ws/btcusdt@kline_15m';
const HISTORY_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=24';

function candleColor(candle) {
  if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return null;
  if (Number(candle.close) > Number(candle.open)) return 'GREEN';
  if (Number(candle.close) < Number(candle.open)) return 'RED';
  return 'DOJI';
}

function parseHistoryRow(row, receivedAt) {
  if (!Array.isArray(row)) return null;
  const start = Number(row[0]);
  const open = Number(row[1]);
  const close = Number(row[4]);
  const closeAt = Number(row[6]);
  if (!Number.isFinite(start) || !(open > 0) || !(close > 0) || !Number.isFinite(closeAt)) return null;
  return {
    start,
    end: start + CANDLE_MS,
    open,
    close,
    closeAt,
    source: 'BINANCE_SPOT_15M',
    receivedAt,
  };
}

class Binance15mCandleFeed {
  constructor({ fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, now = Date.now } = {}) {
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.status = 'WAITING';
    this.historyStatus = 'WAITING';
    this.error = null;
    this.lastMessageAt = null;
    this.reconnectCount = 0;
    this.candles = [];
    this.socket = null;
    this.retryTimer = null;
    this.historyTimer = null;
    this.stopped = true;
  }

  async start() {
    if (!this.stopped) return this.snapshot();
    this.stopped = false;
    await this.refreshHistory();
    this.connect();
    this.historyTimer = setInterval(() => void this.refreshHistory(), 60_000);
    this.historyTimer.unref?.();
    return this.snapshot();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.historyTimer);
    clearTimeout(this.retryTimer);
    this.historyTimer = null;
    this.retryTimer = null;
    if (this.socket) {
      try { this.socket.close(); } catch {}
    }
    this.socket = null;
    this.status = 'STOPPED';
  }

  async refreshHistory() {
    if (typeof this.fetchImpl !== 'function') {
      this.historyStatus = 'ERROR';
      this.error = 'Fetch is unavailable for Binance 15-minute candle history.';
      return;
    }
    try {
      const response = await this.fetchImpl(HISTORY_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance candle request failed (${response.status}).`);
      const rows = await response.json();
      const now = Number(this.now());
      for (const row of rows) {
        const candle = parseHistoryRow(row, now);
        if (candle && candle.end <= now) this.mergeClosedCandle(candle);
      }
      this.historyStatus = this.candles.length ? 'READY' : 'WAITING';
      if (this.historyStatus === 'READY') this.error = null;
    } catch (error) {
      this.historyStatus = this.candles.length ? 'READY' : 'ERROR';
      this.error = String(error?.message || error).slice(0, 180);
    }
  }

  mergeClosedCandle(candle) {
    if (!candle || !Number.isFinite(Number(candle.start))) return;
    const normalized = { ...candle, end: Number(candle.start) + CANDLE_MS };
    const index = this.candles.findIndex(item => Number(item.start) === Number(normalized.start));
    if (index >= 0) this.candles[index] = normalized;
    else this.candles.push(normalized);
    this.candles.sort((a, b) => Number(a.start) - Number(b.start));
    this.candles = this.candles.slice(-24);
  }

  connect() {
    if (this.stopped) return;
    if (typeof this.WebSocketImpl !== 'function') {
      this.status = 'ERROR';
      this.error = 'WebSocket is unavailable in this Node runtime.';
      return;
    }
    this.status = 'CONNECTING';
    try {
      const socket = new this.WebSocketImpl(STREAM_URL);
      this.socket = socket;
      socket.addEventListener('open', () => {
        this.status = 'CONNECTED';
        this.error = null;
      });
      socket.addEventListener('message', event => this.handleMessage(event.data));
      socket.addEventListener('error', () => {
        this.error = 'Binance 15-minute kline stream reported a WebSocket error.';
      });
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = null;
        if (this.stopped) return;
        this.status = 'RECONNECTING';
        this.reconnectCount += 1;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.connect(), 1000);
        this.retryTimer.unref?.();
      });
    } catch (error) {
      this.error = String(error?.message || error).slice(0, 180);
      this.status = 'RECONNECTING';
      this.reconnectCount += 1;
      this.retryTimer = setTimeout(() => this.connect(), 1000);
      this.retryTimer.unref?.();
    }
  }

  handleMessage(raw) {
    try {
      const message = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw));
      const kline = message?.k;
      if (String(kline?.i || '') !== '15m' || kline?.x !== true) return;
      const candle = {
        start: Number(kline.t),
        end: Number(kline.t) + CANDLE_MS,
        open: Number(kline.o),
        close: Number(kline.c),
        closeAt: Number(kline.T),
        source: 'BINANCE_SPOT_15M',
        receivedAt: Number(this.now()),
      };
      if (!Number.isFinite(candle.start) || !(candle.open > 0) || !(candle.close > 0)
        || candle.end > Number(this.now())) return;
      this.mergeClosedCandle(candle);
      this.lastMessageAt = Number(this.now());
      this.historyStatus = this.candles.length ? 'READY' : 'WAITING';
      this.error = null;
    } catch (error) {
      this.error = `Invalid Binance 15-minute kline message: ${String(error?.message || error).slice(0, 120)}`;
    }
  }

  signalForWindow(windowStart) {
    const start = Number(windowStart);
    if (!Number.isFinite(start)) return { status: 'WAITING', side: null, candle: null };
    const candle = this.candles
      .filter(item => Number(item.end) <= start)
      .sort((a, b) => Number(b.end) - Number(a.end))[0] || null;
    if (!candle) {
      return {
        status: 'WAITING_FOR_CLOSED_15M_CANDLE',
        side: null,
        candle: null,
        reason: 'Waiting for the latest completed Binance BTC 15-minute candle before this 5-minute window.',
      };
    }
    const ageMs = start - Number(candle.end);
    if (ageMs < 0 || ageMs >= CANDLE_MS) {
      return {
        status: 'STALE_15M_CANDLE',
        side: null,
        candle: { ...candle, color: candleColor(candle) },
        ageMs,
        reason: 'The last closed 15-minute candle is too old to set this window’s direction.',
      };
    }
    const slotIndex = Math.floor(ageMs / FIVE_MINUTE_MS);
    const color = candleColor(candle);
    const greenSequence = ['DOWN', 'UP', 'UP'];
    const redSequence = ['UP', 'DOWN', 'DOWN'];
    const side = color === 'GREEN' ? greenSequence[slotIndex]
      : color === 'RED' ? redSequence[slotIndex] : null;
    const shares = slotIndex === 2 ? 200 : 100;
    return {
      status: color === 'DOJI' ? 'DOJI_NO_DIRECTION' : `${color}_15M_CANDLE_SLOT_${slotIndex + 1}`,
      side,
      color,
      ageMs,
      slotIndex,
      windowNumber: slotIndex + 1,
      shares,
      sequence: color === 'GREEN' ? greenSequence : color === 'RED' ? redSequence : null,
      candle: { ...candle, color },
      reason: side
        ? `The previous 15-minute BTC candle is ${color.toLowerCase()}; this is 5-minute window ${slotIndex + 1} of 3, so the strategy selects ${side} for ${shares} shares.`
        : 'The most recent closed 15-minute BTC candle is a doji; no side is selected.',
    };
  }

  snapshot() {
    const lastClosedCandle = this.candles[this.candles.length - 1] || null;
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      source: 'BINANCE_SPOT_15M',
      streamUrl: STREAM_URL,
      lastMessageAt: this.lastMessageAt,
      reconnectCount: this.reconnectCount,
      lastClosedCandle: lastClosedCandle ? { ...lastClosedCandle, color: candleColor(lastClosedCandle) } : null,
      error: this.error,
    };
  }
}

module.exports = {
  Binance15mCandleFeed, candleColor, parseHistoryRow, CANDLE_MS, FIVE_MINUTE_MS, STREAM_URL, HISTORY_URL,
};
