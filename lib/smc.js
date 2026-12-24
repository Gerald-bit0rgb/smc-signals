// Smart Money Concepts analysis on closed candles only, so signals do not repaint.

function atr(c, n = 14) {
  const from = Math.max(1, c.length - n);
  let sum = 0;
  for (let i = from; i < c.length; i++) {
    sum += Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
  }
  return sum / Math.max(1, c.length - from);
}

export function structure(c, k = 3) {
  let trend = 0, high = null, low = null, lastHigh = null, lastLow = null;
  const events = [], blocks = [], gaps = [], sweeps = [];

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
        events.push({ type: trend === -dir ? 'CHoCH' : 'BOS', dir, price: level.price, from: level.i, to: i });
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
  }

  // A zone is dead once price closes through an order block or fully fills a gap.
  const alive = (z) => {
    for (let j = z.born + 1; j < c.length; j++) {
      const v = z.kind === 'OB' ? c[j].close : z.dir === 1 ? c[j].low : c[j].high;
      if (z.dir === 1 ? v < z.bottom : v > z.top) return false;
    }
    return true;
  };

  return {
    trend,
    events,
    sweeps,
    zones: [...blocks, ...gaps].filter(alive),
    swingHigh: lastHigh?.price ?? null,
    swingLow: lastLow?.price ?? null,
    atr: atr(c),
  };
}

// Position of price inside the recent dealing range: 0 = low, 1 = high.
function rangePosition(c, price) {
  const recent = c.slice(-60);
  const hi = Math.max(...recent.map((x) => x.high));
  const lo = Math.min(...recent.map((x) => x.low));
  return hi > lo ? Math.min(1, Math.max(0, (price - lo) / (hi - lo))) : 0.5;
}

export function analyze(htfAll, ltfAll, htfSec, ltfSec, now = Date.now() / 1000) {
  const closed = (c, sec) => (c.length && c.at(-1).time + sec > now ? c.slice(0, -1) : c);
  const htf = closed(htfAll, htfSec), ltf = closed(ltfAll, ltfSec);
  if (htf.length < 30 || ltf.length < 30) throw new Error('Not enough candle history for this pair and time frame');

  const h = structure(htf), l = structure(ltf);
  const price = ltfAll.at(-1).close;
  const bias = h.trend;
  const a = l.atr || price * 0.001;
  const pos = rangePosition(htf, price);

  const result = {
    price,
    bias,
    atr: a,
    candleTime: ltf.at(-1).time,
    rangePosition: pos,
    htf: summarize(h, htf),
    ltf: summarize(l, ltf),
    status: 'NO TRADE',
    side: null,
    score: 0,
    factors: [],
    plan: null,
    note: 'The higher time frame has no clear structure yet.',
  };
  if (!bias) return result;

  const dir = bias;
  // Distance from price back to the zone (0 when inside it).
  const distance = (z) => Math.max(0, dir === 1 ? price - z.top : z.bottom - price);
  const usable = (z) => z.dir === dir && (dir === 1 ? price > z.bottom : price < z.top);
  const nearest = (zones, reach) => zones.filter((z) => usable(z) && distance(z) <= reach)
    .sort((x, y) => distance(x) - distance(y) || (x.kind === 'OB' ? -1 : 1))[0];
  const zone = nearest(l.zones, a * 6) || nearest(h.zones, a * 8);

  const lastEvent = l.events.at(-1);
  const sweep = [...l.sweeps].reverse().find((s) => s.dir === dir && ltf.length - 1 - s.to <= 20);
  const atZone = !!zone && distance(zone) <= a * 0.35;
  const fvg = !!zone && l.zones.some((z) => z.kind === 'FVG' && z.dir === dir && z.bottom <= zone.top + a * 0.5 && z.top >= zone.bottom - a * 0.5);
  const word = dir === 1 ? 'bullish' : 'bearish';

  result.side = dir === 1 ? 'BUY' : 'SELL';
  result.factors = [
    { label: `Higher time frame structure is ${word}`, weight: 25, ok: true },
    { label: `Price is in the higher time frame ${dir === 1 ? 'discount' : 'premium'} half`, weight: 10, ok: dir === 1 ? pos < 0.5 : pos > 0.5 },
    { label: `Entry time frame confirms (${lastEvent ? lastEvent.type : 'no break'} ${word})`, weight: 25, ok: l.trend === dir },
    { label: 'Liquidity swept in the last 20 candles', weight: 15, ok: !!sweep },
    { label: 'Price is at an order block or fair value gap', weight: 15, ok: atZone },
    { label: 'Fair value gap supports the zone', weight: 10, ok: fvg },
  ];
  result.score = result.factors.reduce((s, f) => s + (f.ok ? f.weight : 0), 0);

  if (!zone) {
    result.status = 'WAIT';
    result.note = `Bias is ${word}, but there is no fresh zone near price. Wait for a new break of structure.`;
    return result;
  }

  const ready = atZone && l.trend === dir && result.score >= 60;
  const entry = ready ? price : dir === 1 ? Math.min(zone.top, price) : Math.max(zone.bottom, price);
  let sl = dir === 1 ? zone.bottom - a * 0.3 : zone.top + a * 0.3;
  if (Math.abs(entry - sl) < a * 0.8) sl = entry - dir * a * 0.8;
  const risk = Math.abs(entry - sl);
  const tp1 = entry + dir * risk * 2;
  const liquidity = dir === 1 ? h.swingHigh : h.swingLow;
  const tp2 = liquidity != null && (liquidity - tp1) * dir > 0 ? liquidity : entry + dir * risk * 3;

  result.plan = { entry, sl, tp1, tp2, rr1: 2, rr2: Math.abs(tp2 - entry) / risk, zone: { ...zone, time: undefined } };
  result.status = ready ? result.side : 'WAIT';
  result.note = ready
    ? `${result.side} setup is active: both time frames agree and price is at the zone.`
    : l.trend !== dir
      ? `Wait for the entry time frame to shift ${word} (CHoCH) before taking this level.`
      : atZone
        ? 'Price is at the zone but confluence is still weak.'
        : `Wait for price to pull back to the ${zone.kind === 'OB' ? 'order block' : 'fair value gap'}.`;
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
