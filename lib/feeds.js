// Market data from Binance (public REST) and Deriv (public WebSocket).
const BINANCE = 'https://data-api.binance.vision/api/v3';
const DERIV_WS = 'wss://api.derivws.com/trading/v1/options/ws/public';
export const TF = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800 };
const KEEP = 500;

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Binance responded ${res.status}`);
  return res.json();
}

// ---------- Deriv connection ----------
let ws = null, opening = null, reqId = 0;
const pending = new Map();   // req_id -> {resolve, reject}
const subs = new Map();      // subscription id -> series

function connect() {
  if (ws?.readyState === WebSocket.OPEN) return Promise.resolve();
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const sock = new WebSocket(DERIV_WS);
    const timer = setTimeout(() => sock.close(), 10000);
    let ping;
    sock.onopen = () => {
      clearTimeout(timer);
      ws = sock; opening = null;
      ping = setInterval(() => sock.send('{"ping":1}'), 30000);
      resolve();
    };
    sock.onmessage = (e) => onMessage(JSON.parse(e.data));
    sock.onerror = () => {};
    sock.onclose = () => {
      clearTimeout(timer); clearInterval(ping);
      ws = null; opening = null;
      for (const p of pending.values()) p.reject(new Error('Deriv connection closed'));
      pending.clear(); subs.clear();
      for (const [key, s] of series) if (s.source === 'deriv') series.delete(key);
      reject(new Error('Cannot reach Deriv'));
    };
  });
  return opening;
}

function onMessage(m) {
  if (m.msg_type === 'ohlc' && m.ohlc) {
    const s = subs.get(m.subscription?.id);
    if (s) upsert(s, {
      time: Number(m.ohlc.open_time), open: +m.ohlc.open, high: +m.ohlc.high, low: +m.ohlc.low, close: +m.ohlc.close,
    });
  }
  const p = pending.get(m.req_id);
  if (!p) return;
  pending.delete(m.req_id);
  if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
  else p.resolve(m);
}

async function deriv(payload) {
  await connect();
  const req_id = ++reqId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(req_id); reject(new Error('Deriv timed out')); }, 12000);
    pending.set(req_id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ ...payload, req_id }));
  });
}

// ---------- Candle series cache ----------
const series = new Map();

function upsert(s, c) {
  const last = s.candles.at(-1);
  if (!last || c.time > last.time) s.candles.push(c);
  else if (c.time === last.time) s.candles[s.candles.length - 1] = c;
  if (s.candles.length > KEEP) s.candles.shift();
  s.updated = Date.now();
}

const binanceCandle = (k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4] });

const history = (symbol, tf) => ({ ticks_history: symbol, style: 'candles', granularity: TF[tf], count: KEEP, end: 'latest' });
const derivCandles = (res) => (res.candles || []).map((c) => ({ time: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));

export function aggregateWeekly(candles) {
  const weeks = new Map();
  for (const candle of candles) {
    const date = new Date(candle.time * 1000);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    const time = date.getTime() / 1000;
    const week = weeks.get(time);
    if (week) {
      week.high = Math.max(week.high, candle.high);
      week.low = Math.min(week.low, candle.low);
      week.close = candle.close;
    } else {
      weeks.set(time, { time, open: candle.open, high: candle.high, low: candle.low, close: candle.close });
    }
  }
  return [...weeks.values()];
}

async function load(source, symbol, tf) {
  const s = { source, symbol, tf, candles: [], updated: Date.now(), used: Date.now(), live: true };
  if (source === 'binance') {
    s.candles = (await getJson(`${BINANCE}/klines?symbol=${symbol}&interval=${tf}&limit=${KEEP}`)).map(binanceCandle);
    return s;
  }
  const req = history(symbol, tf);
  let res;
  try {
    res = await deriv({ ...req, subscribe: 1 });
  } catch (e) {
    if (e.code !== 'MarketIsClosed') throw e;
    res = await deriv(req);
    s.live = false;
  }
  s.candles = derivCandles(res);
  if (res.subscription) { s.subId = res.subscription.id; subs.set(s.subId, s); }
  return s;
}

export async function getSeries(source, symbol, tf) {
  if (tf === '1w') {
    const daily = await getSeries(source, symbol, '1d');
    return { candles: aggregateWeekly(daily.candles), live: daily.live };
  }
  const key = `${source}:${symbol}:${tf}`;
  let s = series.get(key);
  if (s && !s.live && Date.now() - s.updated > 60000) { series.delete(key); s = null; }
  if (!s) {
    s = { loading: load(source, symbol, tf), used: Date.now(), source };
    series.set(key, s);
    try {
      const loaded = await s.loading;
      series.set(key, loaded);
      return loaded;
    } catch (e) { series.delete(key); throw e; }
  }
  if (s.loading) return s.loading;
  s.used = Date.now();
  if (source === 'binance' && Date.now() - s.updated > 1800) {
    s.refresh ??= getJson(`${BINANCE}/klines?symbol=${symbol}&interval=${tf}&limit=3`)
      .then((rows) => rows.map(binanceCandle).forEach((c) => upsert(s, c)))
      .finally(() => { s.refresh = null; });
    await s.refresh;
  }
  return s;
}

// ---------- Watchlist scanning ----------
// Deriv caps live subscriptions and the rate of history requests, so scans
// do not subscribe: they request one series at a time and reuse the result.
const polled = new Map();
let turn = Promise.resolve();
function paced(job) {
  const mine = turn;
  turn = mine.then(() => new Promise((done) => setTimeout(done, 300)));
  return mine.then(job);
}

export async function getScanSeries(source, symbol, tf) {
  if (tf === '1w') {
    const daily = await getScanSeries(source, symbol, '1d');
    return { candles: aggregateWeekly(daily.candles), live: daily.live };
  }
  const key = `${source}:${symbol}:${tf}`;
  const streamed = series.get(key);
  if (source !== 'deriv' || (streamed && !streamed.loading && streamed.live)) return getSeries(source, symbol, tf);
  const hit = polled.get(key);
  if (hit && Date.now() - hit.at < (TF[tf] >= 3600 ? 300000 : 60000)) return hit.job;
  const job = paced(() => deriv(history(symbol, tf))).then((res) => ({ candles: derivCandles(res), live: true }));
  const entry = { job, at: Infinity }; // shared by every caller while it loads
  polled.set(key, entry);
  job.then(() => { entry.at = Date.now(); }, () => polled.delete(key));
  return job;
}

setInterval(() => {
  for (const [key, s] of series) {
    if (s.loading || Date.now() - s.used < 5 * 60000) continue;
    series.delete(key);
    if (s.subId) { subs.delete(s.subId); deriv({ forget: s.subId }).catch(() => {}); }
  }
}, 60000).unref();

// ---------- Market list ----------
let markets = null, marketsAt = 0;
const DERIV_CATEGORY = { forex: 'forex', indices: 'indices', cryptocurrency: 'crypto', commodities: 'metals', synthetic_index: 'synthetics' };
const FIAT = new Set(['EUR', 'GBP', 'AUD', 'TRY', 'BRL', 'JPY', 'PLN', 'ARS', 'MXN', 'ZAR', 'UAH', 'RON', 'CZK', 'COP']);
const TOP = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT'];

export async function getMarkets() {
  if (markets && Date.now() - marketsAt < 3600000) return markets;
  const [bin, der] = await Promise.allSettled([
    getJson(`${BINANCE}/exchangeInfo`),
    deriv({ active_symbols: 'brief' }),
  ]);
  const list = [];
  if (der.status === 'fulfilled') {
    for (const s of der.value.active_symbols) {
      const symbol = s.underlying_symbol || s.symbol;
      const pip = s.pip_size || s.pip || 0.01;
      list.push({
        id: `deriv:${symbol}`, source: 'deriv', symbol,
        name: s.underlying_symbol_name || s.display_name || symbol,
        category: DERIV_CATEGORY[s.market] || 'synthetics',
        decimals: Math.max(0, Math.round(-Math.log10(pip))),
      });
    }
  }
  if (bin.status === 'fulfilled') {
    const rank = (x) => { const i = TOP.indexOf(x.symbol); return i >= 0 ? i : x.quoteAsset === 'USDT' ? 100 : 200; };
    for (const s of bin.value.symbols.filter((x) => x.status === 'TRADING').sort((a, b) => rank(a) - rank(b) || a.symbol.localeCompare(b.symbol))) {
      const tick = Number(s.filters.find((f) => f.filterType === 'PRICE_FILTER')?.tickSize || 0.01);
      list.push({
        id: `binance:${s.symbol}`, source: 'binance', symbol: s.symbol,
        name: `${s.baseAsset}/${s.quoteAsset}`,
        category: FIAT.has(s.baseAsset) ? 'forex' : 'crypto',
        decimals: Math.max(0, Math.round(-Math.log10(tick))),
      });
    }
  }
  if (!list.length) throw new Error('No market data source is reachable');
  // Majors first, then forex, indices, metals, the rest of crypto, synthetics.
  const MAJORS = ['binance:BTCUSDT', 'binance:ETHUSDT', 'deriv:frxEURUSD', 'deriv:frxGBPUSD', 'deriv:frxUSDJPY', 'deriv:frxXAUUSD', 'deriv:OTC_NDX', 'deriv:OTC_SPC', 'deriv:OTC_DJI', 'deriv:R_75', 'binance:SOLUSDT', 'binance:BNBUSDT', 'binance:XRPUSDT'];
  const ORDER = ['forex', 'indices', 'metals', 'crypto', 'synthetics'];
  const weight = (m) => { const i = MAJORS.indexOf(m.id); return i >= 0 ? i - 100 : ORDER.indexOf(m.category); };
  list.sort((a, b) => weight(a) - weight(b));
  markets = list;
  // Retry sooner if one source failed.
  marketsAt = bin.status === 'fulfilled' && der.status === 'fulfilled' ? Date.now() : Date.now() - 3540000;
  return markets;
}
