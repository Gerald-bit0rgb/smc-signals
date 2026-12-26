import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { aiProvider, commentaryCacheKey, validateCommentary } from '../lib/ai.js';
import {
  buildDrawingCandidates,
  createDrawingAI,
  createDrawingRequestHandler,
  createDrawingSource,
} from '../lib/drawing-ai.js';
import {
  createDrawingRetryController,
  isDrawingRequestRetryable,
  isDrawingResponseCurrent,
} from '../public/drawing-sync.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const candidate = {
  id: 'ltf:swing:100:HH:100.5',
  frame: 'ltf',
  type: 'swing',
  label: 'HH',
  time: 100,
  price: 100.5,
};
const input = { market: 'binance:BTCUSDT', candleTime: 120, candidates: [candidate] };

function responseFor(text, status = 200) {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
  }), { status, headers: { 'content-type': 'application/json' } });
}

function mockFetch(text, onRequest = () => {}) {
  return async (url, options) => {
    onRequest(url, options);
    return responseFor(text);
  };
}

const acceptedSelection = JSON.stringify({
  selected: [{ id: candidate.id, label: 'Major higher high', confidence: 0.92 }],
});

test('selects valid candidate IDs while returning only selection metadata', async () => {
  const generate = createDrawingAI({
    apiKey: 'test-drawing-key',
    fetchImpl: mockFetch(acceptedSelection, (url, options) => {
      assert.match(url, /gemini-2\.5-flash:generateContent$/);
      assert.equal(options.headers['x-goog-api-key'], 'test-drawing-key');
      const body = JSON.parse(options.body);
      assert.deepEqual(JSON.parse(body.contents[0].parts[0].text).candidates, [candidate]);
    }),
  });
  assert.deepEqual(await generate(input), [{
    id: candidate.id,
    label: 'Major higher high',
    confidence: 0.92,
  }]);
});

test('rejects unknown candidate IDs', async () => {
  const generate = createDrawingAI({
    apiKey: 'test-key',
    fetchImpl: mockFetch(JSON.stringify({
      selected: [{ id: 'not-from-the-engine', label: 'Invented', confidence: 0.9 }],
    })),
  });
  await assert.rejects(generate(input), /unknown candidate ID/);
});

test('rejects duplicate candidate selections', async () => {
  const generate = createDrawingAI({
    apiKey: 'test-key',
    fetchImpl: mockFetch(JSON.stringify({
      selected: [
        { id: candidate.id, label: 'First', confidence: 0.9 },
        { id: candidate.id, label: 'Second', confidence: 0.8 },
      ],
    })),
  });
  await assert.rejects(generate(input), /duplicate candidate selections/);
});

test('rejects invalid Gemini JSON', async () => {
  const generate = createDrawingAI({
    apiKey: 'test-key',
    fetchImpl: mockFetch('not JSON'),
  });
  await assert.rejects(generate(input), /invalid JSON/);
});

test('rejects model output that tries to add drawing data', async () => {
  const generate = createDrawingAI({
    apiKey: 'test-key',
    fetchImpl: mockFetch(JSON.stringify({
      selected: [{ id: candidate.id, label: 'Higher high', confidence: 0.9, price: 999 }],
    })),
  });
  await assert.rejects(generate(input), /unsupported selection fields/);
});

test('requires a drawing key and never attempts a request without one', async () => {
  let requests = 0;
  const generate = createDrawingAI({
    apiKey: '',
    fetchImpl: async () => { requests++; throw new Error('must not request'); },
  });
  await assert.rejects(generate(input), /GEMINI_DRAWING_API_KEY is not configured/);
  assert.equal(requests, 0);
});

test('aborts Gemini requests at the configured timeout', async () => {
  const generate = createDrawingAI({
    apiKey: 'test-key',
    timeoutMs: 5,
    fetchImpl: async (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  await assert.rejects(generate(input), /request timed out/);
});

test('caches selections until expiry and deduplicates concurrent requests', async () => {
  let clock = 1_000;
  let requests = 0;
  let release;
  const fetchImpl = async () => {
    requests++;
    await new Promise((resolve) => { release = resolve; });
    return responseFor(acceptedSelection);
  };
  const generate = createDrawingAI({
    apiKey: 'test-key',
    fetchImpl,
    cacheTtlMs: 50,
    now: () => clock,
  });
  const first = generate(input);
  const concurrent = generate(input);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  release();
  assert.deepEqual(await first, await concurrent);
  assert.deepEqual(await generate(input), await first);
  assert.equal(requests, 1);
  clock += 51;
  const expired = generate(input);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await expired;
  assert.equal(requests, 2);
});

test('builds candidates from trusted SMC structure and closed higher-timeframe range', () => {
  const analysis = {
    candleTime: 500,
    htf: {
      legs: [{ time: 200, price: 110, label: 'HH' }],
      events: [{ type: 'BOS', from: 200, to: 300, price: 109, dir: 1 }],
      sweeps: [{ time: 400, price: 111, dir: -1 }],
      zones: [
        { kind: 'OB', time: 250, top: 108, bottom: 105, dir: 1 },
        { kind: 'OB', time: 250, top: 108, bottom: 105, dir: 1 },
      ],
    },
    ltf: {
      legs: [{ time: 300, price: 107, label: 'HL' }],
      events: [{ type: 'CHoCH', from: 300, to: 400, price: 106, dir: -1 }],
      sweeps: [],
      zones: [{ kind: 'FVG', time: 350, top: 105, bottom: 103, dir: 1 }],
    },
  };
  const candidates = buildDrawingCandidates({
    analysis,
    htfCandles: [
      { time: 100, high: 110, low: 90 },
      { time: 200, high: 120, low: 80 },
      { time: 450, high: 999, low: 1 },
    ],
    htfSeconds: 100,
    now: 500,
  });
  assert.ok(candidates.some((item) => item.type === 'swing' && item.label === 'HH' && item.price === 110));
  assert.ok(candidates.some((item) => item.type === 'BOS' && item.price === 109));
  assert.ok(candidates.some((item) => item.type === 'CHoCH' && item.price === 106));
  assert.ok(candidates.some((item) => item.type === 'sweep' && item.time === 400));
  assert.ok(candidates.some((item) => item.type === 'OB' && item.top === 108));
  assert.ok(candidates.some((item) => item.type === 'FVG' && item.bottom === 103));
  assert.ok(candidates.some((item) => item.type === 'premium' && item.top === 120 && item.bottom === 100));
  assert.ok(candidates.some((item) => item.type === 'discount' && item.top === 100 && item.bottom === 80));
  assert.ok(candidates.some((item) => item.type === 'equilibrium' && item.price === 100));
  assert.ok(candidates.every((item) => item.top !== 999 && item.bottom !== 1));
  assert.equal(new Set(candidates.map((item) => item.id)).size, candidates.length);
});

const endpointSnapshot = {
  analysis: {
    candleTime: 120,
    htf: { legs: [{ time: 100, price: 10, label: 'HH' }], events: [], sweeps: [], zones: [] },
    ltf: { legs: [], events: [], sweeps: [], zones: [] },
  },
  htf: [{ time: 100, high: 12, low: 8 }],
};
const endpointSource = createDrawingSource({
  market: 'binance:BTCUSDT',
  ltf: '15m',
  htf: '4h',
  analysis: endpointSnapshot.analysis,
  htfCandles: endpointSnapshot.htf,
  htfSeconds: 14400,
});
const endpointQuery = (sourceSignature = endpointSource.sourceSignature) => new URLSearchParams({
  id: 'binance:BTCUSDT',
  ltf: '15m',
  htf: '4h',
  sourceSignature,
});

const responseContext = {
  market: 'binance:BTCUSDT',
  ltf: '15m',
  htf: '4h',
  candleTime: 120,
  sourceSignature: 'a'.repeat(64),
};

test('retries drawing network failures, 429 and server errors but not client conflicts', () => {
  assert.equal(isDrawingRequestRetryable(undefined, new TypeError('network error')), true);
  assert.equal(isDrawingRequestRetryable(429, new Error('rate limited')), true);
  assert.equal(isDrawingRequestRetryable(503, new Error('unavailable')), true);
  assert.equal(isDrawingRequestRetryable(409, new Error('source changed')), false);
  assert.equal(isDrawingRequestRetryable(400, new Error('bad request')), false);
  assert.equal(isDrawingRequestRetryable(403, new Error('forbidden')), false);
});

test('retries drawing requests with capped exponential backoff and resets on success', () => {
  const scheduled = [];
  const callbacks = [];
  const retry = createDrawingRetryController((signature) => callbacks.push(signature), {
    setTimer: (callback, delay) => {
      scheduled.push({ callback, delay });
      return scheduled.length;
    },
    clearTimer: () => {},
  });
  retry.setSignature('first');
  assert.equal(retry.schedule(), 1_000);
  scheduled.at(-1).callback();
  assert.deepEqual(callbacks, ['first']);
  assert.equal(retry.schedule(), 2_000);
  for (let index = 0; index < 8; index++) {
    scheduled.at(-1).callback();
    retry.schedule();
  }
  assert.equal(scheduled.at(-1).delay, 30_000);
  retry.complete();
  assert.equal(retry.schedule(), 1_000);
});

test('cancels a pending drawing retry when the source signature changes', () => {
  const scheduled = [];
  const cleared = [];
  const callbacks = [];
  const retry = createDrawingRetryController((signature) => callbacks.push(signature), {
    setTimer: (callback, delay) => {
      scheduled.push({ callback, delay });
      return scheduled.length;
    },
    clearTimer: (timer) => cleared.push(timer),
  });
  retry.setSignature('old');
  retry.schedule();
  assert.equal(retry.setSignature('new'), true);
  assert.deepEqual(cleared, [1]);
  scheduled[0].callback();
  assert.deepEqual(callbacks, []);
  assert.equal(retry.schedule(), 1_000);
  assert.equal(retry.isPending('new'), true);
  retry.cancel();
  assert.equal(retry.isPending('new'), false);
  scheduled[1].callback();
  assert.deepEqual(callbacks, []);
});

test('accepts a drawing response matching the currently displayed source', () => {
  assert.equal(isDrawingResponseCurrent(responseContext, responseContext, responseContext, 3, 3), true);
});

test('rejects a response for a newer candle snapshot', () => {
  const newer = { ...responseContext, candleTime: 121, sourceSignature: 'b'.repeat(64) };
  assert.equal(isDrawingResponseCurrent(newer, responseContext, responseContext, 3, 3), false);
});

test('rejects an older asynchronous request after a newer request starts', () => {
  assert.equal(isDrawingResponseCurrent(responseContext, responseContext, responseContext, 3, 4), false);
});

test('rejects drawing responses from another market or timeframe', () => {
  for (const changed of [
    { market: 'binance:ETHUSDT' },
    { ltf: '30m' },
    { htf: '1d' },
  ]) {
    assert.equal(isDrawingResponseCurrent(
      { ...responseContext, ...changed },
      responseContext,
      responseContext,
      3,
      3,
    ), false);
  }
});

test('rejects a response when its structure signature differs from the displayed source', () => {
  const changed = { ...responseContext, sourceSignature: 'c'.repeat(64) };
  assert.equal(isDrawingResponseCurrent(changed, responseContext, responseContext, 3, 3), false);
  assert.equal(isDrawingResponseCurrent(
    responseContext,
    responseContext,
    changed,
    3,
    3,
  ), false);
});

test('drawing API maps selected IDs back to the original candidate data', async () => {
  const handler = createDrawingRequestHandler({
    resolveMarket: async (id) => ({ id }),
    snapshot: async () => endpointSnapshot,
    isAvailable: () => true,
    generate: async ({ candidates }) => [{
      id: candidates[0].id,
      label: 'BUY at 9999',
      confidence: 0.9,
    }],
  });
  const result = await handler(endpointQuery());
  assert.equal(result.status, 200);
  assert.equal(result.body.market, 'binance:BTCUSDT');
  assert.equal(result.body.ltf, '15m');
  assert.equal(result.body.htf, '4h');
  assert.equal(result.body.candleTime, endpointSource.candleTime);
  assert.equal(result.body.sourceSignature, endpointSource.sourceSignature);
  assert.equal(result.body.drawings[0].price, 10);
  assert.equal(result.body.drawings[0].aiLabel, 'HH');
  assert.equal(result.body.drawings[0].aiConfidence, 0.9);
  assert.equal(Object.hasOwn(result.body.drawings[0], 'entry'), false);
});

test('drawing API rejects a fresher source snapshot before calling Gemini', async () => {
  let generateCalls = 0;
  const handler = createDrawingRequestHandler({
    resolveMarket: async (id) => ({ id }),
    snapshot: async () => endpointSnapshot,
    isAvailable: () => true,
    generate: async () => { generateCalls++; return []; },
  });
  const result = await handler(endpointQuery('0'.repeat(64)));
  assert.equal(result.status, 409);
  assert.equal(result.body.candleTime, endpointSource.candleTime);
  assert.equal(result.body.sourceSignature, endpointSource.sourceSignature);
  assert.deepEqual(result.body.drawings, []);
  assert.equal(generateCalls, 0);
});

test('drawing API reports provider failures safely without exposing provider details', async () => {
  const logged = [];
  const handler = createDrawingRequestHandler({
    resolveMarket: async (id) => ({ id }),
    snapshot: async () => endpointSnapshot,
    isAvailable: () => true,
    generate: async () => { throw new Error('private provider response and key'); },
    logger: { error: (...args) => logged.push(args) },
  });
  const result = await handler(endpointQuery());
  assert.equal(result.status, 502);
  assert.deepEqual(result.body.drawings, []);
  assert.doesNotMatch(result.body.error, /private|key/i);
  assert.equal(logged.length, 1);
});

test('drawing API returns unavailable without loading market data when its key is missing', async () => {
  let snapshots = 0;
  const handler = createDrawingRequestHandler({
    resolveMarket: async (id) => ({ id }),
    snapshot: async () => { snapshots++; return endpointSnapshot; },
    isAvailable: () => false,
  });
  const result = await handler(endpointQuery());
  assert.equal(result.status, 503);
  assert.deepEqual(result.body.drawings, []);
  assert.equal(snapshots, 0);
});

test('drawing API rejects malformed query parameters', async () => {
  const handler = createDrawingRequestHandler({
    resolveMarket: async () => { throw new Error('should not resolve'); },
    snapshot: async () => endpointSnapshot,
    isAvailable: () => true,
  });
  assert.equal((await handler(new URLSearchParams('id=pair&id=other'))).status, 400);
  assert.equal((await handler(new URLSearchParams('id=pair&ltf=15m&htf=4h&extra=x'))).status, 400);
});

test('drawing API maps BadRequest market errors to 400 responses', async () => {
  const handler = createDrawingRequestHandler({
    resolveMarket: async () => {
      const error = new Error('Unknown pair');
      error.name = 'BadRequest';
      throw error;
    },
    snapshot: async () => endpointSnapshot,
    isAvailable: () => true,
  });
  const result = await handler(endpointQuery());
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'Unknown pair');
  assert.deepEqual(result.body.drawings, []);
});

test('commentary cache key changes with TP1 and filter state', () => {
  const base = {
    id: 'binance:BTCUSDT', ltf: '15m', htf: '4h', strategyId: 'standard',
    analysis: {
      candleTime: 1000,
      status: 'BUY',
      plan: { id: '1:1000', tp1At: null, filledAt: 1000 },
      htf: { trend: 1, majorTrend: 1 },
      ltf: { trend: 1, majorTrend: 1 },
      filters: {
        session: { ok: true, names: ['London'] },
        news: { blocking: false, available: true },
      },
    },
  };
  const initial = commentaryCacheKey(base);
  const tp1Reached = structuredClone(base);
  tp1Reached.analysis.plan.tp1At = 1060;
  assert.notEqual(commentaryCacheKey(tp1Reached), initial);

  const newsChanged = structuredClone(base);
  newsChanged.analysis.filters.news.blocking = true;
  assert.notEqual(commentaryCacheKey(newsChanged), initial);
});

test('drawing key is not used as the written-analysis provider key', () => {
  const names = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GEMINI_ANALYSIS_API_KEY', 'GEMINI_DRAWING_API_KEY'];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.GEMINI_DRAWING_API_KEY = 'drawing-key';
    assert.equal(aiProvider(), null);
    process.env.GEMINI_ANALYSIS_API_KEY = 'analysis-key';
    assert.equal(aiProvider(), 'Gemini');
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test('commentary is withheld if it contains numeric or price claims', () => {
  const safe = 'VERDICT\nWAIT for confirmation on 15m while 4h structure remains mixed.';
  assert.equal(validateCommentary(safe, ['BTC 100', '15m', '4h']), safe);
  assert.throws(
    () => validateCommentary('TRADE PLAN\nEntry 123.45, stop 120.00.', ['BTC 100']),
    /numeric or price details/,
  );
});

test('commentary cannot invent or contradict the engine direction', () => {
  assert.throws(
    () => validateCommentary('VERDICT\nBUY now.', [], null),
    /contradicted the deterministic signal/,
  );
  assert.throws(
    () => validateCommentary('VERDICT\nSELL now.', [], 'BUY'),
    /contradicted the deterministic signal/,
  );
  assert.equal(
    validateCommentary('VERDICT\nWAIT for more confirmation.', [], 'BUY'),
    'VERDICT\nWAIT for more confirmation.',
  );
});

test('application JavaScript files pass Node syntax checks', () => {
  for (const file of ['server.js', 'public/app.js', 'lib/ai.js', 'lib/smc.js', 'lib/drawing-ai.js']) {
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  }
});
