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

// A leg is a run of candles moving the same way. A high is where a leg up ends and a
// leg down starts; a low is where a leg down ends and a leg up starts. A leg ends after
// `turn` candles of the other colour, so a high or low is known without looking ahead.
// onCandle sees the structure as it stood when each candle closed.
export function structure(c, turn = RULES.legCandles, onCandle) {
  let trend = 0, high = null, low = null;
  let leg = 0, against = 0, top = 0, bottom = 0; // top/bottom: extreme candle since the last turn
  const events = [], blocks = [], gaps = [], sweeps = [], highs = [], lows = [], turns = [];
  let zones = [];
  const extreme = (from, to, key, better) => {
    let k = from;
    for (let j = from + 1; j <= to; j++) if (better(c[j][key], c[k][key])) k = j;
    return k;
  };

  for (let i = 0; i < c.length; i++) {
    if (c[i].high >= c[top].high) top = i;
    if (c[i].low <= c[bottom].low) bottom = i;
    const colour = Math.sign(c[i].close - c[i].open);
    if (!leg) leg = colour;
    else if (colour === leg) against = 0;
    else if (colour) against++;
    if (against >= turn) {
      const first = i - turn + 1; // the first candle of the new leg
      if (leg === 1) {
        high = { i: top, price: c[top].high, broken: false, swept: false };
        highs.push(high);
        turns.push(high);
        bottom = extreme(Math.max(first, top), i, 'low', (x, y) => x < y);
      } else {
        low = { i: bottom, price: c[bottom].low, broken: false, swept: false };
        lows.push(low);
        turns.push(low);
        top = extreme(Math.max(first, bottom), i, 'high', (x, y) => x > y);
      }
      leg = -leg;
      against = 0;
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
    }).slice(-60);

    onCandle?.(i, { trend, zones, events, sweeps, highs, lows, swingHigh: high?.price ?? null, swingLow: low?.price ?? null });
  }

  return {
    trend,
    events,
    sweeps,
    zones,
    highs,
    lows,
    turns,
    swingHigh: high?.price ?? null,
    swingLow: low?.price ?? null,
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
export const RULES = {
  legCandles: 2,    // candles of the other colour that end a leg; 2 tested better than 1
  obFrom: 'either', // order block from the 'ltf' (entry), 'htf' (higher) or 'either' time frame
  minScore: 80,     // higher time frame + confirmation + order block alone is 70
  target: 2,        // first take profit, in multiples of the risk
  stopBuffer: 0.3,  // stop distance beyond the pullback, in ATR
  minStop: 0.8,     // smallest stop distance from the entry, in ATR
  require: [],      // factor keys a setup must have, whatever its score
};

// The higher time frame as it stood after each of its candles.
function timeline(htf, turn) {
  const states = [];
  structure(htf, turn, (i, s) => {
    states[i] = {
      trend: s.trend, swingHigh: s.swingHigh, swingLow: s.swingLow,
      blocks: s.zones.filter((z) => z.kind === 'OB').map((z) => ({ ...z, time: htf[z.i].time })),
    };
  });
  return states;
}

// Where the entry time frame stands against the signal: it pulled back against the higher
// time frame (lower highs and lower lows for a buy) and which order block the pullback reached.
function pullback(i, s, ltf, h, level, dir, rules) {
  const [before, last] = (dir === 1 ? s.lows : s.highs).slice(-2);
  const other = dir === 1 ? s.highs : s.lows;
  const at = other.findLastIndex((p) => p.i === level.from);
  const against = !!last && at > 0 && (before.price - last.price) * dir > 0 && (other[at - 1].price - level.price) * dir > 0;
  let extreme = dir === 1 ? Infinity : -Infinity;
  for (let j = level.from; j <= i; j++) extreme = dir === 1 ? Math.min(extreme, ltf[j].low) : Math.max(extreme, ltf[j].high);
  const a = atr(ltf, 14, i) || ltf[i].close * 0.001;
  // "In" the zone: the pullback reached it and did not run far past it.
  const inside = (z) => z.dir === dir && (dir === 1
    ? extreme <= z.top && extreme >= z.bottom - a * 0.5
    : extreme >= z.bottom && extreme <= z.top + a * 0.5);
  const own = rules.obFrom !== 'htf' && s.zones.findLast((z) => z.kind === 'OB' && z.born <= level.from && inside(z));
  const higher = rules.obFrom !== 'ltf' && h.blocks.findLast(inside);
  const block = higher ? { kind: 'OB', top: higher.top, bottom: higher.bottom, time: higher.time }
    : own ? { kind: 'OB', top: own.top, bottom: own.bottom, time: ltf[own.i].time } : null;
  const gap = s.zones.some((z) => z.kind === 'FVG' && z.born <= level.from && inside(z));
  return { against, extreme, block, gap, atr: a };
}

// A signal: the higher time frame is trending, the entry time frame pulled back into an
// order block, and this candle closed beyond the last leg high (buy) or low (sell).
function findSetup(i, s, ltf, htf, h, hi, used, rules) {
  const dir = h.trend, event = s.events.at(-1);
  if (!dir || !event || event.to !== i || event.dir !== dir) return null;
  const x = ltf[i];
  const p = pullback(i, s, ltf, h, event, dir, rules);
  if (!p.against || !p.block || used.has(`${p.block.kind}${p.block.time}`)) return null;

  const entry = x.close;
  let sl = p.extreme - dir * p.atr * rules.stopBuffer;
  if (Math.abs(entry - sl) < p.atr * rules.minStop) sl = entry - dir * p.atr * rules.minStop;
  const word = dir === 1 ? 'bullish' : 'bearish';
  const pos = rangePosition(htf, entry, hi);
  const factors = [
    { label: `Higher time frame structure is ${word}`, weight: 25, ok: true },
    { label: `Candle closed ${dir === 1 ? 'above the last leg high' : 'below the last leg low'}`, weight: 20, ok: true },
    { label: 'The pullback reached an order block', weight: 25, ok: true },
    { key: 'strong', label: 'The break was made by a strong candle', weight: 10, ok: event.strong },
    { key: 'discount', label: `Entry is in the higher time frame ${dir === 1 ? 'discount' : 'premium'} half`, weight: 10, ok: dir === 1 ? pos < 0.5 : pos > 0.5 },
    { key: 'sweep', label: 'The pullback swept liquidity', weight: 5, ok: s.sweeps.some((w) => w.dir === dir && w.to >= event.from) },
    { key: 'gap', label: 'The pullback filled into a fair value gap', weight: 5, ok: p.gap },
  ];
  const score = factors.reduce((sum, f) => sum + (f.ok ? f.weight : 0), 0);
  if (score < rules.minScore || !rules.require.every((key) => factors.some((f) => f.key === key && f.ok))) return null;

  const risk = Math.abs(entry - sl);
  const tp1 = entry + dir * risk * rules.target;
  const liquidity = dir === 1 ? h.swingHigh : h.swingLow;
  const tp2 = liquidity != null && (liquidity - tp1) * dir > 0 ? liquidity : entry + dir * risk * (rules.target + 1);
  // Entered at the close of the confirmation candle.
  return {
    id: `${dir}:${x.time}`, dir, createdAt: x.time, filledAt: x.time, tp1At: null,
    entry, sl, tp1, tp2, rr1: rules.target, rr2: Math.abs(tp2 - entry) / risk, score, factors, zone: p.block,
  };
}

// Move an open setup forward by one candle. Returns how it ended, or null if it is still open.
// Its levels are never touched here.
function step(p, x) {
  const reached = (price) => (p.dir === 1 ? x.high >= price : x.low <= price);
  const hit = (price) => (p.dir === 1 ? x.low <= price : x.high >= price);
  if (x.time <= p.filledAt) return null;
  // A candle that touches both counts as the stop, so results are never flattered.
  if (hit(p.sl)) return p.tp1At != null && p.tp1At < x.time ? 'tp1' : 'sl';
  if (p.tp1At == null && reached(p.tp1)) p.tp1At = x.time;
  return reached(p.tp2) ? 'tp2' : null;
}

// Walk the candles in order, holding at most one setup at a time.
// `lock` is the setup already shown to people: it is kept exactly as it was.
export function replay(htf, ltf, forming, htfSec, ltfSec, lock, allows, rules = RULES) {
  const states = timeline(htf, rules.legCandles), used = new Set(), done = [];
  let open = null, hi = -1;
  const close = (result, time) => { done.push({ ...open, result, closedAt: time }); open = null; };
  const adopt = () => { open = { ...lock }; used.add(`${lock.zone.kind}${lock.zone.time}`); lock = null; };
  if (lock && lock.createdAt < ltf[0].time) adopt();
  structure(ltf, rules.legCandles, (i, s) => {
    const x = ltf[i];
    while (hi + 1 < htf.length && htf[hi + 1].time + htfSec <= x.time + ltfSec) hi++;
    const h = states[hi];
    if (open && x.time > open.createdAt) {
      const result = step(open, x);
      if (result) close(result, x.time);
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
    result.status = result.side;
    const r = ((price - open.entry) * open.dir) / Math.abs(open.entry - open.sl);
    result.note = `${result.side} trade is open, now ${r >= 0 ? '+' : ''}${r.toFixed(1)}R.${open.tp1At != null ? ' Take profit 1 was hit.' : ''} Levels stay fixed until the stop or the final target.${blocking ? ` Caution: ${paused}` : ''}`;
    return result;
  }
  if (!bias) return result;
  const word = bias === 1 ? 'bullish' : 'bearish';
  result.status = 'WAIT';
  // Where the next signal stands: which of the steps have happened.
  const level = bias === 1 ? l.highs.at(-1) : l.lows.at(-1);
  const p = level && pullback(ltf.length - 1, l, ltf, { blocks: h.zones.filter((z) => z.kind === 'OB').map((z) => ({ ...z, time: htf[z.i].time })) }, { from: level.i, price: level.price }, bias, RULES);
  const side = bias === 1 ? 'above the last leg high' : 'below the last leg low';
  result.trigger = p?.against && !level.broken ? level.price : null;
  result.note = paused ? `${paused} No new setups until then.`
    : !p?.against ? `Higher time frame is ${word}. Waiting for the entry time frame to pull back with legs ${bias === 1 ? 'down' : 'up'}.`
      : !p.block ? 'The entry time frame is pulling back. Waiting for it to reach an order block.'
        : level.broken ? `Waiting for a new leg to break ${side}.`
          : `The pullback reached an order block. Waiting for a candle to close ${side}.`;
  result.factors = [
    { label: `Higher time frame structure is ${word}`, ok: true },
    { label: `Entry time frame pulled back (${bias === 1 ? 'lower highs and lows' : 'higher highs and lows'})`, ok: !!p?.against },
    { label: 'The pullback reached an order block', ok: !!p?.against && !!p.block },
    { label: `Candle closed ${side}`, ok: false },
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
    // The turning points between legs, in time order, for the zigzag on the chart.
    legs: s.turns.slice(-60).map((p) => ({ time: at(p.i), price: p.price })),
    events: s.events.slice(-6).map((e) => ({ type: e.type, dir: e.dir, price: e.price, from: at(e.from), to: at(e.to) })),
    sweeps: s.sweeps.slice(-4).map((e) => ({ dir: e.dir, price: e.price, time: at(e.to) })),
    zones: [1, -1].flatMap((d) => ['OB', 'FVG'].flatMap((k) =>
      s.zones.filter((z) => z.dir === d && z.kind === k).slice(-3)
        .map((z) => ({ kind: k, dir: d, top: z.top, bottom: z.bottom, time: at(z.i) })))),
  };
}
