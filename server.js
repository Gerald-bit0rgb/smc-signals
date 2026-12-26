import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TF, getMarkets, getSeries, getScanSeries } from './lib/feeds.js';
import { analyze, STRATEGY_PRESETS } from './lib/smc.js';
import { loadNews, marketFilter } from './lib/filters.js';
import { aiProvider, commentaryCacheKey, explain } from './lib/ai.js';
import { createDrawingRequestHandler, createDrawingSource, drawingAIAvailable } from './lib/drawing-ai.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/drawing-sync.js': ['public/drawing-sync.js', 'text/javascript'],
  '/manual-drawings.js': ['public/manual-drawings.js', 'text/javascript'],
  '/replay-stats.js': ['public/replay-stats.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/art.jpg': ['public/art.jpg', 'image/jpeg'],
  '/logo.png': ['public/logo.png', 'image/png'],
  '/mt5': ['public/mt5.html', 'text/html; charset=utf-8'],
  '/SMCBridge.mq5': ['mt5/SMCBridge.mq5', 'application/octet-stream'],
  '/chart.js': ['node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js', 'text/javascript'],
};

class BadRequest extends Error {
  constructor(message) {
    super(message);
    this.name = 'BadRequest';
  }
}

async function resolve(id, ltf, htf) {
  if (!TF[ltf] || !TF[htf] || TF[htf] <= TF[ltf]) throw new BadRequest('The higher time frame must be larger than the entry time frame');
  const market = (await getMarkets()).find((m) => m.id === id);
  if (!market) throw new BadRequest('Unknown pair');
  return market;
}

const locks = new Map();
function strategyPreset(id, ltf, htf) {
  const preset = STRATEGY_PRESETS[id];
  if (!preset) throw new BadRequest('Unknown signal strategy');
  if (preset.experimental && (ltf !== '15m' || htf !== '4h')) {
    throw new BadRequest('The HTF-zone experiment is available only for 15m entry / 4h higher timeframes');
  }
  return preset;
}

async function snapshot(market, ltf, htf, get = getSeries, strategyId = 'standard') {
  const preset = strategyPreset(strategyId, ltf, htf);
  const [l, h] = await Promise.all([
    get(market.source, market.symbol, ltf),
    get(market.source, market.symbol, htf),
    loadNews(),
  ]);
  const key = `${market.id}|${ltf}|${htf}|${strategyId}`;
  const analysis = analyze(h.candles, l.candles, TF[htf], TF[ltf], locks.get(key),
    marketFilter(market, TF[ltf]), undefined, preset.rules);
  analysis.strategy = strategyId;
  analysis.strategyLabel = preset.label;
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
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('x-frame-options', 'SAMEORIGIN');
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

let streams = 0;
async function stream(req, res, q) {
  const [id, ltf, htf] = [q.get('id'), q.get('ltf'), q.get('htf')];
  const strategyId = q.get('strategy') || 'standard';
  strategyPreset(strategyId, ltf, htf);
  const market = await resolve(id, ltf, htf);
  if (streams >= 200) return json(res, 503, { error: 'Server is busy' });
  let data = await snapshot(market, ltf, htf, getSeries, strategyId);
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
      data = await snapshot(market, ltf, htf, getSeries, strategyId);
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
  const strategyId = q.get('strategy') || 'standard';
  const requestedCandleTime = q.get('candleTime');
  if (requestedCandleTime != null
    && (!/^\d{1,12}$/.test(requestedCandleTime) || !Number.isSafeInteger(Number(requestedCandleTime)))) {
    throw new BadRequest('The AI source candle time is invalid');
  }
  const preset = strategyPreset(strategyId, ltf, htf);
  const market = await resolve(id, ltf, htf);
  const provider = aiProvider();
  if (!provider) return json(res, 503, { error: 'AI is not connected yet. Add GEMINI_ANALYSIS_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY to the service variables.', missingKey: true });
  const data = await snapshot(market, ltf, htf, getSeries, strategyId);
  const { analysis } = data;
  if (requestedCandleTime != null && Number(requestedCandleTime) !== analysis.candleTime) {
    return json(res, 409, { error: 'The chart changed before commentary was generated. Analyse the current snapshot again.' });
  }
  // Cache once per engine snapshot so commentary cannot silently describe older candles.
  const key = commentaryCacheKey({
    id, ltf, htf, strategyId, analysis,
  });
  if (!aiCache.has(key)) {
    if (Date.now() - aiWindow > 3600000) { aiWindow = Date.now(); aiCount = 0; }
    if (aiCount >= Number(process.env.AI_HOURLY_LIMIT || 60)) return json(res, 429, { error: 'Hourly AI limit reached. Try again later.' });
    aiCount++;
    const structure = (frame) => ({
      trend: frame.trend,
      majorTrend: frame.majorTrend,
      legs: frame.legs.slice(-8).map((leg) => leg.label),
      events: frame.events.map(({ type, dir }) => ({ type, direction: dir === 1 ? 'bullish' : 'bearish' })),
      sweeps: frame.sweeps.map(({ dir }) => dir === 1 ? 'bullish' : 'bearish'),
      zones: [...new Set(frame.zones.map((zone) => zone.kind))],
    });
    const p = analysis.plan, session = analysis.filters?.session, news = analysis.filters?.news;
    const engine = {
      strategy: preset.label,
      status: analysis.status,
      side: analysis.side,
      htf: structure(analysis.htf),
      ltf: structure(analysis.ltf),
      factors: analysis.factors.map(({ label, ok, mandatory }) => ({ label, passed: ok, mandatory: Boolean(mandatory) })),
      plan: p ? {
        present: true,
        side: p.dir === 1 ? 'BUY' : 'SELL',
        alreadyFilled: p.filledAt != null,
        tp1Reached: p.tp1At != null,
        zone: `${p.zone.frame} ${p.zone.kind}`,
        entryDistance: 'within configured chase limit',
        stopDistance: 'within configured maximum',
        target: 'nearest opposing higher-timeframe swing passed the minimum reward-to-risk filter',
      } : null,
      filters: analysis.filters ? {
        session: { allowed: session?.ok ?? null, names: session?.names ?? [] },
        news: { blocking: Boolean(news?.blocking), available: news?.available ?? null },
      } : null,
    };
    const job = explain({
      pair: market.name, entryTimeframe: ltf, higherTimeframe: htf, engine,
    }).then((text) => ({
      text, provider, at: Date.now(), candleTime: analysis.candleTime, strategy: strategyId,
    }));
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
  const strategyId = q.get('strategy') || 'standard';
  strategyPreset(strategyId, ltf, htf);
  const out = await Promise.all(ids.map(async (id) => {
    try {
      const market = await resolve(id, ltf, htf);
      const { analysis: a } = await snapshot(market, ltf, htf, getScanSeries, strategyId);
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
