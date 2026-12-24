// Compare signal rules over long candle history:  node scripts/backtest.js
// Candles are downloaded once into BACKTEST_DIR. Rules are judged on the older 60%
// of each series ("tune") and checked on the newest 40% ("test").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replay, RULES } from '../lib/smc.js';
import { marketFilter } from '../lib/filters.js';
import { TF } from '../lib/feeds.js';

const DIR = process.env.BACKTEST_DIR || path.join(os.tmpdir(), 'smc-backtest');
fs.mkdirSync(DIR, { recursive: true });

// symbol, category, assumed round-trip cost (spread and fees) as a share of price
const PAIRS = [
  ...['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE'].map((c) => [`${c}USDT`, 'crypto', 0.0005, `${c}/USDT`]),
  ...['EUR/USD', 'GBP/USD', 'USD/JPY', 'AUD/USD', 'USD/CAD', 'USD/CHF', 'EUR/JPY', 'GBP/JPY']
    .map((n) => [`frx${n.replace('/', '')}`, 'forex', 0.00012, n]),
  ['frxXAUUSD', 'metals', 0.00015, 'Gold/USD'],
  ['OTC_NDX', 'indices', 0.0001, 'US Tech 100'], ['OTC_SPC', 'indices', 0.0001, 'US 500'],
  ['OTC_DJI', 'indices', 0.0001, 'Wall Street 30'], ['OTC_GDAXI', 'indices', 0.0001, 'Germany 40'],
  ['R_25', 'synthetics', 0.0001], ['R_75', 'synthetics', 0.0001], ['R_100', 'synthetics', 0.0001],
];
const COMBOS = [['1m', '15m'], ['5m', '1h'], ['15m', '1h'], ['15m', '4h'], ['1h', '4h']];
const WANT = { '1m': 20000, '5m': 20000, '15m': 15000, '1h': 8000, '4h': 3000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Download ----------
let ws, ping, reqId = 0;
const pending = new Map();
async function deriv(payload) {
  if (ws?.readyState !== WebSocket.OPEN) {
    ws = new WebSocket('wss://api.derivws.com/trading/v1/options/ws/public');
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('Cannot reach Deriv')); });
    ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.req_id)?.(m); };
    clearInterval(ping);
    ping = setInterval(() => ws.send('{"ping":1}'), 20000);
  }
  const req_id = ++reqId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Deriv timed out')), 15000);
    pending.set(req_id, (m) => { clearTimeout(timer); pending.delete(req_id); m.error ? reject(new Error(m.error.message)) : resolve(m); });
    ws.send(JSON.stringify({ ...payload, req_id }));
  });
}

async function page(symbol, tf, end) {
  if (!symbol.endsWith('USDT')) {
    for (let tries = 0; ; tries++) {
      try {
        const res = await deriv({ ticks_history: symbol, style: 'candles', granularity: TF[tf], count: 2000, end: end ?? 'latest' });
        await sleep(1500);
        return res.candles.map((c) => ({ time: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
      } catch (e) {
        if (tries > 5 || !/rate limit/.test(e.message)) throw e;
        await sleep(65000);
      }
    }
  }
  const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=1000${end ? `&endTime=${end * 1000}` : ''}`);
  if (!res.ok) throw new Error(`Binance responded ${res.status}`);
  return (await res.json()).map((k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4] }));
}

async function candles(symbol, tf) {
  const file = path.join(DIR, `${symbol}_${tf}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file));
  const all = new Map();
  let end = null;
  while (all.size < WANT[tf]) {
    const rows = await page(symbol, tf, end);
    const before = all.size;
    rows.forEach((c) => all.set(c.time, c));
    if (all.size === before) break;
    end = Math.min(...rows.map((c) => c.time)) - 1;
  }
  const out = [...all.values()].sort((a, b) => a.time - b.time);
  fs.writeFileSync(file, JSON.stringify(out));
  return out;
}

// ---------- Compare ----------
// Each variant changes one thing from the rules the app started with.
const BASE = { ...RULES, minScore: 70, stopBuffer: 0.3, minStop: 0.8 };
const with_ = (o) => ({ ...BASE, ...o });
const VARIANTS = {
  'current rules': RULES,
  'starting rules': BASE,
  'score 80+': with_({ minScore: 80 }),
  'score 90+': with_({ minScore: 90 }),
  'needs strong break + sweep': with_({ require: ['strong', 'sweep'] }),
  'needs discount/premium': with_({ require: ['discount'] }),
  'needs all three': with_({ require: ['strong', 'sweep', 'discount'] }),
  'order blocks only': with_({ zones: ['OB'] }),
  'gaps only': with_({ zones: ['FVG'] }),
  'wider stop': with_({ stopBuffer: 1, minStop: 1.5 }),
  'target 1R': with_({ target: 1 }),
  'target 1.5R': with_({ target: 1.5 }),
  'target 3R': with_({ target: 3 }),
  'wider stop, target 1.5R': with_({ stopBuffer: 1, minStop: 1.5, target: 1.5 }),
  'wider stop, score 80+': with_({ stopBuffer: 1, minStop: 1.5, minScore: 80 }),
};

const stats = {}; // combo -> variant -> part -> totals
for (const [symbol, category, cost, name] of PAIRS) {
  for (const [l, h] of COMBOS) {
    let ltf, htf;
    try { ltf = (await candles(symbol, l)).slice(0, -1); htf = (await candles(symbol, h)).slice(0, -1); }
    catch (e) { console.error(symbol, l, e.message); continue; }
    if (ltf.length < 500 || htf.length < 100) continue;
    // Entry candles older than the higher time frame history have no bias to follow.
    ltf = ltf.filter((c) => c.time >= htf[60].time);
    if (ltf.length < 500) continue;
    const split = ltf[Math.floor(ltf.length * 0.6)].time;
    const { allows } = marketFilter({ category, name: name ?? symbol }, TF[l]);
    for (const [variant, rules] of Object.entries(VARIANTS)) {
      for (const d of replay(htf, ltf, null, TF[h], TF[l], null, allows, rules).done) {
        if (d.filledAt == null) continue;
        // The whole trade closes at the first target or the stop, as the MT5 add-on does by default.
        const r = d.result === 'sl' ? -1 : d.rr1;
        const part = d.createdAt < split ? 'tune' : 'test';
        const t = (((stats[`${l}/${h}`] ??= {})[variant] ??= {})[part] ??= { n: 0, r: 0, net: 0 });
        t.n++; t.r += r; t.net += r - (cost * d.entry) / Math.abs(d.entry - d.sl);
      }
    }
  }
  console.error('done', symbol);
}

const show = (t) => (t ? `${String(t.n).padStart(5)} trades ${(t.r / t.n).toFixed(2).padStart(6)}R ${(t.net / t.n).toFixed(2).padStart(6)}R net` : '    no trades');
for (const [combo, rows] of Object.entries(stats)) {
  console.log(`\n${combo}${' '.repeat(28 - combo.length)}tune (older 60%)               test (newest 40%)`);
  for (const [variant, p] of Object.entries(rows)) console.log(`${variant.padEnd(28)}${show(p.tune)}   ${show(p.test)}`);
}
process.exit();
