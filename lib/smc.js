// Smart Money Concepts analysis. Structure and new setups use closed candles only.
// A setup's entry, stop loss and targets are set once and never recalculated.

function atr(c, n = 14, end = c.length - 1) {
  const from = Math.max(1, end - n + 1);
  let sum = 0;
  for (let i = from; i <= end; i++) {
    sum += Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
  }
  return sum / Math.max(1, end - from + 1);
}

// onCandle sees the structure as it stood when each candle closed.
export function structure(c, k = 3, onCandle) {
  let trend = 0, high = null, low = null, lastHigh = null, lastLow = null;
  const events = [], blocks = [], gaps = [], sweeps = [];
  let zones = [];

  for (let i = 0; i < c.length; i++) {
    // A swing at i-k is confirmed once k candles have closed after it.
    const p = i - k;
    if (p >= k) {
      let isHigh = true, isLow = true;
      for (let j = p - k; j <= p + k; j++) {
        if (j === p) continue;
        if (c[j].high >= c[p].high) isHigh = false;
        if (c[j].low <= c[p].low) isLow = false;
      }
      if (isHigh) { high = { i: p, price: c[p].high, broken: false, swept: false }; lastHigh = high; }
      if (isLow) { low = { i: p, price: c[p].low, broken: false, swept: false }; lastLow = low; }
    }

    const x = c[i];
    for (const [level, dir] of [[high, 1], [low, -1]]) {
      if (!level || level.broken) continue;
      const closedBeyond = dir === 1 ? x.close > level.price : x.close < level.price;
      const wickBeyond = dir === 1 ? x.high > level.price : x.low < level.price;
      if (closedBeyond) {
        level.broken = true;
        // Displacement: the break was made by a strong candle, not a drift.
        const strong = Math.abs(x.close - x.open) >= atr(c, 14, i) * 0.8;
        events.push({ type: trend === -dir ? 'CHoCH' : 'BOS', dir, price: level.price, from: level.i, to: i, strong });
        trend = dir;
        // Order block: the last opposite candle at the extreme before the break.
        let ob = -1;
        for (let j = i - 1; j >= level.i; j--) {
          if (dir === 1 ? c[j].close >= c[j].open : c[j].close <= c[j].open) continue;
          if (ob < 0 || (dir === 1 ? c[j].low < c[ob].low : c[j].high > c[ob].high)) ob = j;
        }
        if (ob >= 0) blocks.push({ kind: 'OB', dir, i: ob, born: i, top: c[ob].high, bottom: c[ob].low });
      } else if (wickBeyond && !level.swept) {
        level.swept = true;
        // Wick through liquidity and close back inside. A swept high is bearish.
        sweeps.push({ dir: -dir, price: level.price, from: level.i, to: i });
      }
    }

    if (i >= 2) {
      const a = c[i - 2];
      if (x.low > a.high) gaps.push({ kind: 'FVG', dir: 1, i: i - 1, born: i, top: x.low, bottom: a.high });
      if (x.high < a.low) gaps.push({ kind: 'FVG', dir: -1, i: i - 1, born: i, top: a.low, bottom: x.high });
    }

    // A zone is dead once price closes through an order block or fully fills a gap,
    // and "tapped" once price has come back into it at all.
    for (const z of [...blocks.splice(0), ...gaps.splice(0)]) zones.push(z);
    zones = zones.filter((z) => {
      if (z.born >= i) return true;
      if (z.dir === 1 ? x.low <= z.top : x.high >= z.bottom) z.tapped = true;
      const v = z.kind === 'OB' ? x.close : z.dir === 1 ? x.low : x.high;
      return z.dir === 1 ? v >= z.bottom : v <= z.top;
    });

    onCandle?.(i, { trend, zones, events, sweeps, swingHigh: lastHigh?.price ?? null, swingLow: lastLow?.price ?? null });
  }

  return {
    trend,
    events,
    sweeps,
    zones,
    swingHigh: lastHigh?.price ?? null,
    swingLow: lastLow?.price ?? null,
    atr: atr(c),
  };
}

// Position of price inside the recent dealing range: 0 = low, 1 = high.
function rangePosition(c, price, end = c.length - 1) {
  let hi = -Infinity, lo = Infinity;
  for (let i = Math.max(0, end - 59); i <= end; i++) { hi = Math.max(hi, c[i].high); lo = Math.min(lo, c[i].low); }
  return hi > lo ? Math.min(1, Math.max(0, (price - lo) / (hi - lo))) : 0.5;
}

// Tunable in one place so scripts/backtest.js can compare alternatives.
// The score and stop values lost the least after costs in that comparison; none showed a clear profit.
export const RULES = {
  minScore: 80,
  target: 2,        // first take profit, in multiples of the risk
  stopBuffer: 1,    // stop distance beyond the zone, in ATR
  minStop: 1.5,     // smallest stop distance from the entry, in ATR
  require: [],      // factor keys a setup must have, whatever its score
  zones: ['OB', 'FVG'],
};
const EXPIRY = 96; // entry candles a pending entry waits before it is dropped

// The higher time frame as it stood after each of its candles.
function timeline(htf) {
  const states = [];
  structure(htf, 3, (i, s) => { states[i] = { trend: s.trend, swingHigh: s.swingHigh, swingLow: s.swingLow }; });
  return states;
}

// Score every untouched zone in the bias direction and return the best as a new setup.
function findSetup(i, s, ltf, htf, h, hi, used, rules) {
  const dir = h.trend;
  if (!dir || s.trend !== dir) return null;
  const x = ltf[i], a = atr(ltf, 14, i) || x.close * 0.001;
  const event = [...s.events].reverse().find((e) => e.dir === dir);
  if (!event || i - event.to > 30) return null;
  const sweep = [...s.sweeps].reverse().find((w) => w.dir === dir && i - w.to <= 30);
  const word = dir === 1 ? 'bullish' : 'bearish';
  const open = s.zones.filter((z) => z.dir === dir && rules.zones.includes(z.kind) && !z.tapped && !used.has(`${z.kind}${ltf[z.i].time}`)
    && (dir === 1 ? x.close > z.top : x.close < z.bottom)
    && Math.abs(x.close - (dir === 1 ? z.top : z.bottom)) <= a * 6
    && z.top - z.bottom <= a * 3);
  let best = null;
  for (const z of open) {
    const stacked = open.some((o) => o.kind !== z.kind && o.bottom <= z.top + a * 0.5 && o.top >= z.bottom - a * 0.5);
    const pos = rangePosition(htf, dir === 1 ? z.top : z.bottom, hi);
    const factors = [
      { label: `Higher time frame structure is ${word}`, weight: 25, ok: true },
      { label: `Entry time frame confirms (${event.type} ${word})`, weight: 20, ok: true },
      { key: 'strong', label: 'The break was made by a strong candle', weight: 15, ok: event.strong },
      { key: 'discount', label: `Entry is in the higher time frame ${dir === 1 ? 'discount' : 'premium'} half`, weight: 15, ok: dir === 1 ? pos < 0.5 : pos > 0.5 },
      { key: 'sweep', label: 'Liquidity was swept before the setup', weight: 15, ok: !!sweep },
      { key: 'stacked', label: 'Order block and fair value gap overlap', weight: 10, ok: stacked },
    ];
    const score = factors.reduce((sum, f) => sum + (f.ok ? f.weight : 0), 0);
    const distance = Math.abs(x.close - (dir === 1 ? z.top : z.bottom));
    const has = rules.require.every((key) => factors.some((f) => f.key === key && f.ok));
    if (has && score >= rules.minScore && (!best || score > best.score || (score === best.score && distance < best.distance))) {
      best = { z, score, factors, distance };
    }
  }
  if (!best) return null;
  const { z, score, factors } = best;
  const entry = dir === 1 ? z.top : z.bottom;
  let sl = dir === 1 ? z.bottom - a * rules.stopBuffer : z.top + a * rules.stopBuffer;
  if (Math.abs(entry - sl) < a * rules.minStop) sl = entry - dir * a * rules.minStop;
  const risk = Math.abs(entry - sl);
  const tp1 = entry + dir * risk * rules.target;
  const liquidity = dir === 1 ? h.swingHigh : h.swingLow;
  const tp2 = liquidity != null && (liquidity - tp1) * dir > 0 ? liquidity : entry + dir * risk * (rules.target + 1);
  return {
    id: `${dir}:${x.time}`, dir, createdAt: x.time, filledAt: null, tp1At: null,
    entry, sl, tp1, tp2, rr1: rules.target, rr2: Math.abs(tp2 - entry) / risk, score, factors,
    zone: { kind: z.kind, top: z.top, bottom: z.bottom, time: ltf[z.i].time },
  };
}

// Move an open setup forward by one candle. Returns how it ended, or null if it is still open.
// Its levels are never touched here.
function step(p, x) {
  const reached = (price) => (p.dir === 1 ? x.high >= price : x.low <= price);
  const hit = (price) => (p.dir === 1 ? x.low <= price : x.high >= price);
  if (p.filledAt == null) {
    if (hit(p.entry)) p.filledAt = x.time;
    else return reached(p.tp1) ? 'missed' : null;
  }
  if (x.time < p.filledAt) return null;
  // A candle that touches both counts as the stop, so results are never flattered.
  if (hit(p.sl)) return p.tp1At != null && p.tp1At < x.time ? 'tp1' : 'sl';
  // On the fill candle the high may have come before the entry, so no target counts yet.
  if (x.time === p.filledAt) return null;
  if (p.tp1At == null && reached(p.tp1)) p.tp1At = x.time;
  return reached(p.tp2) ? 'tp2' : null;
}

// Walk the candles in order, holding at most one setup at a time.
// `lock` is the setup already shown to people: it is kept exactly as it was.
export function replay(htf, ltf, forming, htfSec, ltfSec, lock, allows, rules = RULES) {
  const states = timeline(htf), used = new Set(), done = [];
  let open = null, hi = -1;
  const close = (result, time) => { done.push({ ...open, result, closedAt: time }); open = null; };
  const adopt = () => { open = { ...lock }; used.add(`${lock.zone.kind}${lock.zone.time}`); lock = null; };
  if (lock && lock.createdAt < ltf[0].time) adopt();
  structure(ltf, 3, (i, s) => {
    const x = ltf[i];
    while (hi + 1 < htf.length && htf[hi + 1].time + htfSec <= x.time + ltfSec) hi++;
    const h = states[hi];
    if (open && x.time > open.createdAt) {
      const result = step(open, x);
      if (result) close(result, x.time);
      else if (open.filledAt == null && h) {
        if (h.trend !== open.dir) close('cancelled', x.time);
        else if ((x.time - open.createdAt) / ltfSec >= EXPIRY) close('expired', x.time);
      }
    }
    if (lock && lock.createdAt === x.time) adopt();
    else if (!open && h && i >= 30 && allows(x.time + ltfSec)) {
      open = findSetup(i, s, ltf, htf, h, hi, used, rules);
      if (open) used.add(`${open.zone.kind}${open.zone.time}`);
    }
  });
  // Older candles than the lock (a cached scan): still show the locked setup.
  if (lock) adopt();
  if (open && forming && forming.time > open.createdAt) {
    const result = step(open, forming);
    if (result) close(result, forming.time);
  }
  return { open, done };
}

export function analyze(htfAll, ltfAll, htfSec, ltfSec, lock = null, filter = null, now = Date.now() / 1000) {
  const closed = (c, sec) => (c.length && c.at(-1).time + sec > now ? c.slice(0, -1) : c);
  const htf = closed(htfAll, htfSec), ltf = closed(ltfAll, ltfSec);
  if (htf.length < 30 || ltf.length < 30) throw new Error('Not enough candle history for this pair and time frame');

  const h = structure(htf), l = structure(ltf);
  const price = ltfAll.at(-1).close;
  const bias = h.trend;
  const forming = ltfAll.length > ltf.length ? ltfAll.at(-1) : null;
  const { open, done } = replay(htf, ltf, forming, htfSec, ltfSec, lock, filter?.allows ?? (() => true));

  // Trades that were actually entered, over the candles on the chart.
  const trades = done.filter((d) => d.filledAt != null);
  const record = {
    wins: trades.filter((d) => d.result !== 'sl').length,
    losses: trades.filter((d) => d.result === 'sl').length,
  };
  const last = done.at(-1);

  const result = {
    price,
    bias,
    atr: l.atr || price * 0.001,
    candleTime: ltf.at(-1).time,
    rangePosition: rangePosition(htf, price),
    htf: summarize(h, htf),
    ltf: summarize(l, ltf),
    status: 'NO TRADE',
    side: null,
    score: 0,
    factors: [],
    plan: open,
    filters: filter?.now ?? null,
    record,
    last: last ? { side: last.dir === 1 ? 'BUY' : 'SELL', result: last.result, entry: last.entry, closedAt: last.closedAt, filled: last.filledAt != null } : null,
    note: 'The higher time frame has no clear structure yet.',
  };

  const session = filter?.now.session, blocking = filter?.now.news.blocking;
  const paused = blocking ? `High-impact ${blocking.currency} news (${blocking.title}), within 30 minutes.`
    : session && !session.ok ? `Outside the ${session.names.join(' / ')} session.` : '';
  if (open) {
    result.side = open.dir === 1 ? 'BUY' : 'SELL';
    result.score = open.score;
    result.factors = open.factors;
    if (open.filledAt != null) {
      result.status = result.side;
      const r = ((price - open.entry) * open.dir) / Math.abs(open.entry - open.sl);
      result.note = `${result.side} trade is open, now ${r >= 0 ? '+' : ''}${r.toFixed(1)}R.${open.tp1At != null ? ' Take profit 1 was hit.' : ''} Levels stay fixed until the stop or the final target.${blocking ? ` Caution: ${paused}` : ''}`;
    } else {
      result.status = 'WAIT';
      result.note = `Levels are locked. Waiting for price to reach the entry at the ${open.zone.kind === 'OB' ? 'order block' : 'fair value gap'}.${paused ? ` Caution: ${paused}` : ''}`;
    }
    return result;
  }
  if (!bias) return result;
  const word = bias === 1 ? 'bullish' : 'bearish';
  result.status = 'WAIT';
  result.note = paused ? `${paused} No new setups until then.` : l.trend !== bias
    ? `Higher time frame is ${word}. Waiting for the entry time frame to turn ${word} (CHoCH).`
    : `Both time frames are ${word}, but no untouched zone scores ${RULES.minScore} or more yet.`;
  result.factors = [
    { label: `Higher time frame structure is ${word}`, ok: true },
    { label: `Entry time frame structure is ${word}`, ok: l.trend === bias },
    { label: 'A high quality untouched zone is in reach', ok: false },
  ];
  return result;
}

// Chart-ready structure with candle times in place of indexes.
function summarize(s, c) {
  const at = (i) => c[i].time;
  return {
    trend: s.trend,
    swingHigh: s.swingHigh,
    swingLow: s.swingLow,
    events: s.events.slice(-6).map((e) => ({ type: e.type, dir: e.dir, price: e.price, from: at(e.from), to: at(e.to) })),
    sweeps: s.sweeps.slice(-4).map((e) => ({ dir: e.dir, price: e.price, time: at(e.to) })),
    zones: [1, -1].flatMap((d) => ['OB', 'FVG'].flatMap((k) =>
      s.zones.filter((z) => z.dir === d && z.kind === k).slice(-3)
        .map((z) => ({ kind: k, dir: d, top: z.top, bottom: z.bottom, time: at(z.i) })))),
  };
}
