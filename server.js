import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TF, getMarkets, getSeries, getScanSeries } from './lib/feeds.js';
import { analyze } from './lib/smc.js';
import { loadNews, marketFilter } from './lib/filters.js';
import { aiProvider, explain } from './lib/ai.js';
import { createDrawingRequestHandler, createDrawingSource, drawingAIAvailable } from './lib/drawing-ai.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/drawing-sync.js': ['public/drawing-sync.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/art.jpg': ['public/art.jpg', 'image/jpeg'],
  '/logo.png': ['public/logo.png', 'image/png'],
  '/mt5': ['public/mt5.html', 'text/html; charset=utf-8'],
  '/SMCBridge.mq5': ['mt5/SMCBridge.mq5', 'application/octet-stream'],
  '/chart.js': ['node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js', 'text/javascript'],
};

class BadRequest extends Error {}

async function resolve(id, ltf, htf) {
  if (!TF[ltf] || !TF[htf] || TF[htf] <= TF[ltf]) throw new BadRequest('The higher time frame must be larger than the entry time frame');
  const market = (await getMarkets()).find((m) => m.id === id);
  if (!market) throw new BadRequest('Unknown pair');
  return market;
}

const locks = new Map();
async function snapshot(market, ltf, htf, get = getSeries) {
  const [l, h] = await Promise.all([
    get(market.source, market.symbol, ltf),
    get(market.source, market.symbol, htf),
    loadNews(),
  ]);
  const key = `${market.id}|${ltf}|${htf}`;
  const analysis = analyze(h.candles, l.candles, TF[htf], TF[ltf], locks.get(key), marketFilter(market, TF[ltf]));
  // Remember the setup on show, so its levels cannot shift as older candles drop out of history.
  if (analysis.plan) {
    locks.set(key, analysis.plan);
    if (locks.size > 2000) locks.delete(locks.keys().next().value);
  } else locks.delete(key);
  const open = l.live && l.candles.at(-1).time + TF[ltf] * 3 > Date.now() / 1000;
  if (!open) {
    analysis.status = 'MARKET CLOSED';
    analysis.note = 'This market is closed or not ticking. Levels are from the last session.';
  }
  return { ltf: l.candles, htf: h.candles, analysis, open };
}

const handleDrawingRequest = createDrawingRequestHandler({ resolveMarket: resolve, snapshot });

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

let streams = 0;
async function stream(req, res, q) {
  const [id, ltf, htf] = [q.get('id'), q.get('ltf'), q.get('htf')];
  const market = await resolve(id, ltf, htf);
  if (streams >= 200) return json(res, 503, { error: 'Server is busy' });
  let data = await snapshot(market, ltf, htf);
  if (res.destroyed) return;
  streams++;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  const send = (event, body) => res.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
  const sourceSignature = (current) => {
    try {
      return createDrawingSource({
        market: market.id,
        ltf,
        htf,
        analysis: current.analysis,
        htfCandles: current.htf,
        htfSeconds: TF[htf],
      }).sourceSignature;
    } catch (error) {
      console.error('Drawing source signature failed', error instanceof Error ? error.message : 'Unknown error');
      return null;
    }
  };
  send('snapshot', { ...data, drawingSourceSignature: sourceSignature(data) });
  let timer, done = false;
  const tick = async () => {
    try {
      data = await snapshot(market, ltf, htf);
      if (!done) send('tick', {
        ltf: data.ltf.slice(-3),
        htf: data.htf.slice(-3),
        analysis: data.analysis,
        open: data.open,
        drawingSourceSignature: sourceSignature(data),
      });
    } catch (e) {
      if (!done) send('problem', { error: e.message });
    }
    if (!done) timer = setTimeout(tick, 2000);
  };
  timer = setTimeout(tick, 2000);
  res.on('close', () => { done = true; clearTimeout(timer); streams--; });
}

// AI calls cost money: cache per candle and cap the hourly total.
const aiCache = new Map();
let aiWindow = 0, aiCount = 0;
async function ai(res, q) {
  const [id, ltf, htf] = [q.get('id'), q.get('ltf'), q.get('htf')];
  const market = await resolve(id, ltf, htf);
  const provider = aiProvider();
  if (!provider) return json(res, 503, { error: 'AI is not connected yet. Add GEMINI_ANALYSIS_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY to the service variables.', missingKey: true });
  const data = await snapshot(market, ltf, htf);
  const { analysis } = data;
  // One written read per setup, so the text does not change from candle to candle.
  const key = [id, ltf, htf, analysis.plan?.id ?? analysis.candleTime, analysis.status,
    analysis.htf.trend, analysis.ltf.trend, analysis.htf.majorTrend, analysis.ltf.majorTrend].join('|');
  if (!aiCache.has(key)) {
    if (Date.now() - aiWindow > 3600000) { aiWindow = Date.now(); aiCount = 0; }
    if (aiCount >= Number(process.env.AI_HOURLY_LIMIT || 60)) return json(res, 429, { error: 'Hourly AI limit reached. Try again later.' });
    aiCount++;
    const rows = (c) => c.slice(-40).map((x) => [x.time, x.open, x.high, x.low, x.close]);
    // Levels at the market's precision, so the written read quotes what the chart shows.
    const n = (v) => Number(v.toFixed(market.decimals)), p = analysis.plan;
    const engine = p ? { ...analysis, plan: { ...p, entry: n(p.entry), sl: n(p.sl), tp1: n(p.tp1), tp2: n(p.tp2), rr2: Number(p.rr2.toFixed(1)) } } : analysis;
    const job = explain({
      pair: market.name, entryTimeframe: ltf, higherTimeframe: htf, engine,
      candleColumns: ['unixTime', 'open', 'high', 'low', 'close'],
      higherCandles: rows(data.htf), entryCandles: rows(data.ltf),
    }).then((text) => ({ text, provider, at: Date.now() }));
    aiCache.set(key, job);
    job.catch(() => aiCache.delete(key));
    if (aiCache.size > 500) aiCache.delete(aiCache.keys().next().value);
  }
  json(res, 200, await aiCache.get(key));
}

// Signal feed for the MetaTrader 5 add-on: one key=value per line, read-only.
// The add-on calls this itself, so it works with no browser open.
const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
async function mt5(res, q) {
  const name = plain(q.get('symbol') || '');
  const [ltf, htf] = [q.get('ltf'), q.get('htf')];
  // MT5 says EURUSD or "Volatility 75 Index"; Deriv's feed says frxEURUSD or R_75 with that name.
  const found = name && (await getMarkets()).find((m) => m.source === 'deriv'
    && [m.name, m.symbol, m.symbol.replace(/^(frx|cry)/, '')].some((x) => plain(x) === name));
  if (!found) throw new BadRequest('Unknown pair');
  if (TF[ltf] < TF['15m']) throw new BadRequest('Set EntryTimeframe to 15m or higher: 1m and 5m signals lost heavily in testing');
  const { analysis: a } = await snapshot(await resolve(found.id, ltf, htf), ltf, htf);
  // The add-on must not join a trade that already reached its first target,.
  // During news or outside the session, the levels are left out: the add-on then skips the entry
  // but still remembers what it already traded, so the same setup is not traded twice.
  const paused = a.filters.news.blocking || !a.filters.session.ok;
  const lines = { status: a.plan?.tp1At ? 'WAIT' : a.status,
    ...(a.plan && !paused && { entry: a.plan.entry, sl: a.plan.sl, tp1: a.plan.tp1, tp2: a.plan.tp2 }) };
  res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
  res.end(Object.entries(lines).map(([k, v]) => `${k}=${v}\n`).join(''));
}

async function scan(res, q) {
  const ids = (q.get('ids') || '').split(',').filter(Boolean).slice(0, 51);
  const [ltf, htf] = [q.get('ltf'), q.get('htf')];
  const out = await Promise.all(ids.map(async (id) => {
    try {
      const market = await resolve(id, ltf, htf);
      const { analysis: a } = await snapshot(market, ltf, htf, getScanSeries);
      const p = a.plan, n = (v) => v.toFixed(market.decimals);
      return { id, name: market.name, status: a.status, side: a.side, score: a.score,
        ...(p && { levels: `Entry ${n(p.entry)} · SL ${n(p.sl)} · TP ${n(p.tp1)}` }) };
    } catch (e) {
      return { id, error: e.message };
    }
  }));
  json(res, 200, out);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      return res.end(await readFile(path.join(root, file)));
    }
    if (url.pathname === '/health') return json(res, 200, { ok: true });
    if (url.pathname === '/api/markets') return json(res, 200, { markets: await getMarkets(), ai: aiProvider(), drawingAI: drawingAIAvailable() });
    if (url.pathname === '/api/stream') return await stream(req, res, url.searchParams);
    if (url.pathname === '/api/mt5') return await mt5(res, url.searchParams);
    if (url.pathname === '/api/scan') return await scan(res, url.searchParams);
    if (url.pathname === '/api/ai' && req.method === 'POST') return await ai(res, url.searchParams);
    if (url.pathname === '/api/drawings' && req.method === 'POST') {
      const result = await handleDrawingRequest(url.searchParams);
      return json(res, result.status, result.body);
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!(e instanceof BadRequest)) console.error(url.pathname, e.message);
    if (!res.headersSent) json(res, e instanceof BadRequest ? 400 : 502, { error: e.message });
    else res.end();
  }
}).listen(PORT, '0.0.0.0', () => console.log(`listening on ${PORT}`));
