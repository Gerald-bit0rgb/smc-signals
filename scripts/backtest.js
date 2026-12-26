// Compare the baseline revision with current rules over long candle history:
// node scripts/backtest.js (override the baseline with BACKTEST_BASELINE_REF)
// Candles are downloaded once into BACKTEST_DIR. Rules are judged on the older 60%
// of each series ("tune") and checked on the newest 40% ("test").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as upgraded from '../lib/smc.js';
import { marketFilter } from '../lib/filters.js';
import { TF } from '../lib/feeds.js';

const DIR = process.env.BACKTEST_DIR || path.join(os.tmpdir(), 'smc-backtest');
fs.mkdirSync(DIR, { recursive: true });
const BASELINE_REF = process.env.BACKTEST_BASELINE_REF || '45f5263';
const baselineSource = execFileSync('git', ['show', `${BASELINE_REF}:lib/smc.js`], { encoding: 'utf8' });
const baseline = await import(`data:text/javascript;base64,${Buffer.from(baselineSource).toString('base64')}`);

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
const COMBOS = [['15m', '1h'], ['15m', '4h'], ['1h', '4h']];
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
// Each variant changes one thing from the current rules.
const with_ = (o) => ({ ...upgraded.RULES, ...o });
const VARIANTS = {
  'upgraded rules': upgraded.RULES,
  'order blocks only': with_({ arrays: ['OB'] }),
  'order blocks and gaps': with_({ arrays: ['OB', 'FVG'] }),
  'no discount/premium array': with_({ arrays: ['OB', 'BRK', 'FVG', 'IFVG', 'RB'] }),
  'higher frame zones only': with_({ from: 'htf' }),
  'needs two confluences': with_({ minScore: 85 }),
  'needs liquidity sweep': with_({ require: ['sweep'] }),
  'needs discount/premium': with_({ require: ['discount'] }),
  'target 1R': with_({ target: 1 }),
  'target 3R': with_({ target: 3 }),
};
const RUNS = [
  { name: `baseline ${BASELINE_REF.slice(0, 7)}`, engine: baseline, rules: baseline.RULES },
  ...Object.entries(VARIANTS).map(([name, rules]) => ({ name, engine: upgraded, rules })),
];

const stats = {}; // combo -> ruleset -> part -> trades
function atrAt(candles, time) {
  const end = candles.findIndex((c) => c.time === time);
  if (end < 1) return null;
  const from = Math.max(1, end - 13);
  let sum = 0;
  for (let i = from; i <= end; i++) {
    sum += Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close),
    );
  }
  return sum / (end - from + 1);
}

function realizedRR(trade, candles) {
  const risk = Math.abs(trade.entry - trade.sl);
  if (!(risk > 0)) return null;
  if (trade.result === 'sl') return -1;
  if (trade.result === 'tp1' || (trade.result === 'cancelled' && trade.tp1At != null)) {
    return trade.rr1 ?? ((trade.tp1 - trade.entry) * trade.dir) / risk;
  }
  if (trade.result === 'tp2') return trade.rr2 ?? ((trade.tp2 - trade.entry) * trade.dir) / risk;
  const exit = trade.exit ?? candles.find((c) => c.time === trade.closedAt)?.close;
  return Number.isFinite(exit) ? ((exit - trade.entry) * trade.dir) / risk : null;
}

function summarize(trades = []) {
  const rows = trades.map(({ trade, candles, cost }) => {
    const risk = Math.abs(trade.entry - trade.sl);
    const atr = atrAt(candles, trade.filledAt);
    const entryDistanceAtr = Number.isFinite(trade.entryDistanceAtr)
      ? trade.entryDistanceAtr
      : trade.zone && atr
        ? Math.max(0, (trade.entry - (trade.dir === 1 ? trade.zone.top : trade.zone.bottom)) * trade.dir) / atr
        : null;
    const rr = realizedRR(trade, candles);
    return {
      rr,
      net: rr == null ? null : rr - (cost * trade.entry) / risk,
      entryDistanceAtr,
      stopAtr: atr ? risk / atr : null,
      expired: trade.result === 'expired',
      time: trade.filledAt,
    };
  }).filter((row) => row.rr != null && row.net != null);
  if (!rows.length) return null;

  const sortedStops = rows.map((row) => row.stopAtr).filter(Number.isFinite).sort((a, b) => a - b);
  const middle = Math.floor(sortedStops.length / 2);
  const median = !sortedStops.length ? null
    : sortedStops.length % 2 ? sortedStops[middle]
      : (sortedStops[middle - 1] + sortedStops[middle]) / 2;
  let equity = 0, peak = 0, maxDrawdown = 0;
  for (const row of rows.sort((a, b) => a.time - b.time)) {
    equity += row.net;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  const avg = (key) => {
    const values = rows.map((row) => row[key]).filter(Number.isFinite);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  };
  return {
    n: rows.length,
    entryDistance: avg('entryDistanceAtr'),
    medianStop: median,
    avgRR: avg('rr'),
    winRate: rows.filter((row) => row.net > 0).length / rows.length,
    expectancy: avg('net'),
    maxDrawdown,
    expired: rows.filter((row) => row.expired).length,
  };
}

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
    for (const { name: runName, engine, rules } of RUNS) {
      for (const d of engine.replay(htf, ltf, null, TF[h], TF[l], null, allows, rules).done) {
        if (d.filledAt == null) continue;
        const part = d.createdAt < split ? 'tune' : 'test';
        const trades = (((stats[`${l}/${h}`] ??= {})[runName] ??= {})[part] ??= []);
        trades.push({ trade: d, candles: ltf, cost });
      }
    }
  }
  console.error('done', symbol);
}

const show = (trades) => {
  const t = summarize(trades);
  if (!t) return 'no trades';
  const n = (value, suffix = '') => value == null ? 'n/a' : `${value.toFixed(2)}${suffix}`;
  return `${t.n} signals | entry ${n(t.entryDistance, ' ATR')} | median SL ${n(t.medianStop, ' ATR')} | avg RR ${n(t.avgRR, 'R')} | win ${n(t.winRate * 100, '%')} | expectancy ${n(t.expectancy, 'R')} | max DD ${n(t.maxDrawdown, 'R')} | expired ${t.expired}`;
};
for (const [combo, rows] of Object.entries(stats)) {
  console.log(`\n${combo} (older 60% tune / newest 40% out-of-sample)`);
  for (const [runName, parts] of Object.entries(rows)) {
    console.log(`${runName}\n  tune: ${show(parts.tune)}\n  test: ${show(parts.test)}`);
  }
}
process.exit();
