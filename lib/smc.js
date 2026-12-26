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
export function structure(c, turn = RULES.legCandles, onCandle, minSwing = RULES.minSwing) {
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
    // With a minimum swing size, only a new extreme cancels the turn: one candle of the old
    // colour in the middle of a reversal does not.
    else if (colour === leg) { if (!minSwing || (leg === 1 ? top : bottom) === i) against = 0; }
    else if (colour) against++;
    // A turn also has to travel far enough from the extreme, or it is only noise.
    const travelled = leg === 1 ? c[top].high - c[i].close : c[i].close - c[bottom].low;
    if (against >= turn && (!minSwing || travelled >= atr(c, 14, i) * minSwing)) {
      const first = Math.max(0, i - turn + 1); // the first candle of the new leg
      if (leg === 1) {
        high = { i: top, price: c[top].high, broken: false, swept: false };
        highs.push(high);
        turns.push(high);
        // Rejection block: the wick left where the leg turned.
        const body = Math.max(c[top].open, c[top].close);
        if (c[top].high > body) zones.push({ kind: 'RB', dir: -1, i: top, born: i, top: c[top].high, bottom: body });
        bottom = extreme(Math.max(first, top), i, 'low', (x, y) => x < y);
      } else {
        low = { i: bottom, price: c[bottom].low, broken: false, swept: false };
        lows.push(low);
        turns.push(low);
        const body = Math.min(c[bottom].open, c[bottom].close);
        if (c[bottom].low < body) zones.push({ kind: 'RB', dir: 1, i: bottom, born: i, top: body, bottom: c[bottom].low });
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

    // A zone is dead once a candle closes through it, and "tapped" once price has come back
    // into it at all. A dead order block turns into a breaker and a dead gap into an inverse
    // gap, both pointing the other way.
    for (const z of [...blocks.splice(0), ...gaps.splice(0)]) zones.push(z);
    const flipped = [];
    zones = zones.filter((z) => {
      if (z.born >= i) return true;
      if (z.dir === 1 ? x.low <= z.top : x.high >= z.bottom) z.tapped = true;
      if (z.dir === 1 ? x.close >= z.bottom : x.close <= z.top) return true;
      const kind = { OB: 'BRK', FVG: 'IFVG' }[z.kind];
      if (kind) flipped.push({ kind, dir: -z.dir, i: z.i, born: i, top: z.top, bottom: z.bottom });
      return false;
    });
    zones = zones.concat(flipped).slice(-80);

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
  minSwing: 0,      // and how far that turn must travel, in ATR, to count as a high or low
  // PD arrays the pullback may reach: order block, breaker, fair value gap, inverse gap,
  // rejection block, and PD = the discount (buy) or premium (sell) half of the range.
  arrays: ['OB', 'BRK', 'FVG', 'IFVG', 'RB', 'PD'],
  from: 'either',   // zones from the 'ltf' (entry), 'htf' (higher) or 'either' time frame
  minScore: 80,     // higher time frame + confirmation + any one PD array is 80
  target: 2,        // first take profit, in multiples of the risk
  minTargetRR: 2,   // nearest opposing higher-timeframe swing must offer at least 1:2
  stopBuffer: 0.3,  // stop distance beyond the pullback, in ATR
  minStop: 0.8,     // smallest stop distance from the entry, in ATR
  maxChaseAtr: 0.75,
  maxStopAtr: 2.5,
  maxTradeBars: 96,
  require: [],      // factor keys a setup must have, whatever its score
};

export const STRATEGY_PRESETS = Object.freeze({
  standard: Object.freeze({ label: 'Standard', experimental: false, rules: RULES }),
  'htf-zones': Object.freeze({
    label: 'HTF zones experiment (15m / 4h)',
    experimental: true,
    rules: Object.freeze({
      ...RULES,
      arrays: Object.freeze([...RULES.arrays]),
      require: Object.freeze([...RULES.require]),
      from: 'htf',
    }),
  }),
});

// The higher time frame as it stood after each of its candles.
function timeline(htf, turn) {
  const states = [];
  structure(htf, turn.legCandles, (i, s) => {
    states[i] = {
      trend: s.trend, swingHigh: s.swingHigh, swingLow: s.swingLow,
      highs: s.highs.map((level) => ({ ...level })),
      lows: s.lows.map((level) => ({ ...level })),
      zones: s.zones.map((z) => ({ ...z, time: htf[z.i].time })),
    };
  }, turn.minSwing);
  return states;
}

const ARRAY_NAMES = {
  OB: 'order block', BRK: 'breaker block', FVG: 'fair value gap',
  IFVG: 'inverse fair value gap', RB: 'rejection block',
};

// Where the entry time frame stands against the signal: it pulled back against the higher
// time frame (lower highs and lower lows for a buy) and which PD arrays the pullback reached.
function pullback(i, s, ltf, htf, h, hi, level, dir, rules) {
  const [before, last] = (dir === 1 ? s.lows : s.highs).slice(-2);
  const other = dir === 1 ? s.highs : s.lows;
  const at = other.findLastIndex((p) => p.i === level.from);
  const against = !!last && at > 0 && (before.price - last.price) * dir > 0 && (other[at - 1].price - level.price) * dir > 0;
  let extreme = dir === 1 ? Infinity : -Infinity;
  for (let j = level.from; j <= i; j++) extreme = dir === 1 ? Math.min(extreme, ltf[j].low) : Math.max(extreme, ltf[j].high);
  const a = atr(ltf, 14, i) || ltf[i].close * 0.001;
  // "In" a zone: the pullback reached it and did not run far past it. It must be older than the pullback.
  const inside = (z) => z.dir === dir && rules.arrays.includes(z.kind) && (dir === 1
    ? extreme <= z.top && extreme >= z.bottom - a * 0.5
    : extreme >= z.bottom && extreme <= z.top + a * 0.5);
  const start = ltf[level.from].time;
  const higher = rules.from === 'ltf' ? [] : h.zones.filter((z) => z.time < start && inside(z)).map((z) => ({ ...z, frame: 'higher' }));
  const own = rules.from === 'htf' ? [] : s.zones.filter((z) => z.born <= level.from && inside(z)).map((z) => ({ ...z, frame: 'entry', time: ltf[z.i].time }));
  // Order blocks first, then the newest zone, higher time frame before entry.
  const rank = Object.keys(ARRAY_NAMES);
  const arrays = [...higher.reverse(), ...own.reverse()].sort((x, y) => rank.indexOf(x.kind) - rank.indexOf(y.kind));
  // Premium / discount: which half of the higher time frame range the pullback reached.
  const pos = rangePosition(htf, extreme, hi);
  if (rules.arrays.includes('PD') && (dir === 1 ? pos < 0.5 : pos > 0.5)) {
    let top = -Infinity, bottom = Infinity;
    for (let j = Math.max(0, hi - 59); j <= hi; j++) { top = Math.max(top, htf[j].high); bottom = Math.min(bottom, htf[j].low); }
    const mid = (top + bottom) / 2;
    arrays.push({ kind: 'PD', frame: 'higher', time: start, top: dir === 1 ? mid : top, bottom: dir === 1 ? bottom : mid });
  }
  return { against, extreme, arrays, atr: a };
}

const arrayName = (z, dir) => (z.kind === 'PD' ? (dir === 1 ? 'discount zone' : 'premium zone') : `${z.frame} time frame ${ARRAY_NAMES[z.kind]}`);

export function mandatoryConditions(direction, pullbackReached, close, level) {
  const bullish = direction === 1;
  const bearish = direction === -1;
  const comparison = bullish ? 'above' : 'below';
  const reference = bullish ? 'last leg high' : 'last leg low';
  const confirmed = Number.isFinite(close) && Number.isFinite(level)
    && (bullish ? close > level : bearish && close < level);
  return [
    {
      key: 'trend',
      mandatory: true,
      label: 'Higher-timeframe trend',
      requirement: bullish ? 'is bullish' : bearish ? 'is bearish' : 'is unclear',
      ok: bullish || bearish,
    },
    {
      key: 'pullback',
      mandatory: true,
      label: 'Entry-timeframe pullback',
      requirement: 'reached an eligible PD array',
      ok: Boolean(pullbackReached),
    },
    {
      key: 'confirmation',
      mandatory: true,
      label: 'Confirmation candle',
      requirement: `must close ${comparison} the ${reference}`,
      comparison,
      reference,
      price: Number.isFinite(level) ? level : null,
      ok: confirmed,
    },
  ];
}

// A signal: the higher time frame is trending, the entry time frame pulled back into a
// PD array, and this candle closed beyond the last leg high (buy) or low (sell).
export function selectStructuralTarget(dir, entry, risk, h, rules = RULES) {
  const levels = (dir === 1 ? h.highs : h.lows) ?? [];
  const target = levels
    .filter((level) => !level.broken && Number.isFinite(level.price) && (level.price - entry) * dir > 0)
    .sort((a, b) => (a.price - b.price) * dir)[0]?.price;
  if (target == null || !(risk > 0)) return null;
  const rr2 = ((target - entry) * dir) / risk;
  if (rr2 < rules.minTargetRR) return null;
  const rr1 = Math.min(rules.target, rr2);
  return { tp1: entry + dir * risk * rr1, tp2: target, rr1, rr2 };
}

export function findSetup(i, s, ltf, htf, h, hi, used, rules = RULES) {
  const dir = h.trend, event = s.events.at(-1);
  if (!dir || !event || event.to !== i || event.dir !== dir) return null;
  const x = ltf[i];
  const p = pullback(i, s, ltf, htf, h, hi, event, dir, rules);
  // Each zone gives one signal. The discount / premium half can give another on a new leg.
  const fresh = p.arrays.filter((z) => z.kind === 'PD' || !used.has(`${z.kind}${z.time}`));
  const mandatory = mandatoryConditions(dir, p.against && fresh.length > 0, x.close, event.price);
  if (mandatory.some((condition) => !condition.ok)) return null;
  const selected = fresh[0];
  const zone = { kind: selected.kind, frame: selected.frame, top: selected.top, bottom: selected.bottom, time: selected.time };

  const entry = x.close;
  const zoneBoundary = dir === 1 ? zone.top : zone.bottom;
  const entryDistanceAtr = Math.max(0, (entry - zoneBoundary) * dir) / p.atr;
  if (entryDistanceAtr > rules.maxChaseAtr) return null;
  let sl = p.extreme - dir * p.atr * rules.stopBuffer;
  if (Math.abs(entry - sl) < p.atr * rules.minStop) sl = entry - dir * p.atr * rules.minStop;
  const risk = Math.abs(entry - sl);
  const stopAtr = risk / p.atr;
  if (stopAtr > rules.maxStopAtr) return null;
  const targets = selectStructuralTarget(dir, entry, risk, h, rules);
  if (!targets) return null;
  const word = dir === 1 ? 'bullish' : 'bearish';
  const pos = rangePosition(htf, entry, hi);
  const names = [...new Set(fresh.map((z) => arrayName(z, dir)))];
  const factors = [
    { label: `Higher time frame structure is ${word}`, weight: 30, ok: true },
    { label: `Candle closed ${dir === 1 ? 'above the last leg high' : 'below the last leg low'}`, weight: 30, ok: true },
    { label: `The pullback reached: ${names.slice(0, 3).join(', ')}`, weight: 20, ok: true },
    { key: 'strong', label: 'The break was made by a strong candle', weight: 5, ok: event.strong },
    { key: 'discount', label: `Entry is in the higher time frame ${dir === 1 ? 'discount' : 'premium'} half`, weight: 5, ok: dir === 1 ? pos < 0.5 : pos > 0.5 },
    { key: 'sweep', label: 'The pullback swept liquidity', weight: 5, ok: s.sweeps.some((w) => w.dir === dir && w.to >= event.from) },
    { key: 'stacked', label: 'More than one PD array lines up', weight: 5, ok: names.length > 1 },
  ];
  const score = factors.reduce((sum, f) => sum + (f.ok ? f.weight : 0), 0);
  if (score < rules.minScore || !rules.require.every((key) => factors.some((f) => f.key === key && f.ok))) return null;

  // Entered at the close of the confirmation candle.
  return {
    id: `${dir}:${x.time}`, dir, createdAt: x.time, filledAt: x.time, tp1At: null,
    entry, sl, ...targets, score, factors, zone,
    entryAtr: p.atr, entryDistanceAtr, stopAtr, barsHeld: 0, lastCountedAt: x.time,
  };
}

// Move an open setup forward by one candle. Returns how it ended, or null if it is still open.
// Its levels are never touched here.
function step(p, x, closed = true, rules = RULES) {
  const reached = (price) => (p.dir === 1 ? x.high >= price : x.low <= price);
  const hit = (price) => (p.dir === 1 ? x.low <= price : x.high >= price);
  if (x.time <= p.filledAt) return null;
  // A candle that touches both counts as the stop, so results are never flattered.
  if (hit(p.sl)) return p.tp1At != null && p.tp1At < x.time ? 'tp1' : 'sl';
  if (p.tp1At == null && reached(p.tp1)) p.tp1At = x.time;
  if (reached(p.tp2)) return 'tp2';
  if (closed) {
    p.barsHeld = (p.barsHeld ?? 0) + 1;
    p.lastCountedAt = x.time;
    if (p.barsHeld >= rules.maxTradeBars) return p.tp1At != null ? 'tp1' : 'expired';
  }
  return null;
}

// Walk the candles in order, holding at most one setup at a time.
// `lock` is the setup already shown to people: it is kept exactly as it was.
export function replay(htf, ltf, forming, htfSec, ltfSec, lock, allows, rules = RULES) {
  const states = timeline(htf, rules), used = new Set(), done = [];
  let open = lock ? { ...lock } : null, hi = -1;
  let resumeAfter = lock?.lastCountedAt ?? lock?.createdAt ?? -Infinity;
  const close = (result, time, exit) => { done.push({ ...open, result, closedAt: time, ...(exit != null && { exit }) }); open = null; };
  if (lock?.zone) used.add(`${lock.zone.kind}${lock.zone.time}`);
  structure(ltf, rules.legCandles, (i, s) => {
    const x = ltf[i];
    while (hi + 1 < htf.length && htf[hi + 1].time + htfSec <= x.time + ltfSec) hi++;
    const h = states[hi];
    if (open && x.time > resumeAfter && x.time > open.createdAt) {
      const result = step(open, x, true, rules);
      if (result) close(result, x.time, result === 'sl' ? open.sl : result === 'tp1' ? open.tp1 : result === 'tp2' ? open.tp2 : x.close);
      // The higher time frame turned against the trade: the reason for it is gone.
      else if (h?.trend === -open.dir) close('cancelled', x.time, x.close);
    }
    if (!open && h && i >= 30 && allows(x.time + ltfSec)) {
      open = findSetup(i, s, ltf, htf, h, hi, used, rules);
      if (open) used.add(`${open.zone.kind}${open.zone.time}`);
    }
  }, rules.minSwing);
  if (open && forming && forming.time > open.createdAt) {
    const result = step(open, forming, false, rules);
    if (result) close(result, forming.time, result === 'sl' ? open.sl : result === 'tp1' ? open.tp1 : result === 'tp2' ? open.tp2 : forming.close);
  }
  return { open, done };
}

export function analyze(htfAll, ltfAll, htfSec, ltfSec, lock = null, filter = null, now = Date.now() / 1000, rules = RULES) {
  const closed = (c, sec) => (c.length && c.at(-1).time + sec > now ? c.slice(0, -1) : c);
  const htf = closed(htfAll, htfSec), ltf = closed(ltfAll, ltfSec);
  if (htf.length < 30 || ltf.length < 30) throw new Error('Not enough candle history for this pair and time frame');

  const h = structure(htf, rules.legCandles, undefined, rules.minSwing);
  const l = structure(ltf, rules.legCandles, undefined, rules.minSwing);
  const price = ltfAll.at(-1).close;
  const bias = h.trend;
  const forming = ltfAll.length > ltf.length ? ltfAll.at(-1) : null;
  const { open, done } = replay(htf, ltf, forming, htfSec, ltfSec, lock, filter?.allows ?? (() => true), rules);

  // Trades that were actually entered, over the candles on the chart.
  const trades = done.filter((d) => d.filledAt != null);
  const record = {
    wins: trades.filter((d) => ['tp1', 'tp2'].includes(d.result) || (d.result === 'cancelled' && d.tp1At != null)).length,
    losses: trades.filter((d) => d.result === 'sl').length,
    expired: trades.filter((d) => d.result === 'expired').length,
  };
  const last = done.at(-1);

  const result = {
    price,
    bias,
    atr: l.atr || price * 0.001,
    candleTime: ltf.at(-1).time,
    rangePosition: rangePosition(htf, price),
    htf: summarize(h, htf, rules),
    ltf: summarize(l, ltf, rules),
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
  const hi = htf.length - 1;
  const higher = { zones: h.zones.map((z) => ({ ...z, time: htf[z.i].time })) };
  const p = level && pullback(ltf.length - 1, l, ltf, htf, higher, hi, { from: level.i, price: level.price }, bias, rules);
  const side = bias === 1 ? 'above the last leg high' : 'below the last leg low';
  result.trigger = p?.against && !level.broken ? level.price : null;
  result.note = paused ? `${paused} No new setups until then.`
    : !p?.against ? `Higher time frame is ${word}. Waiting for the entry time frame to pull back with legs ${bias === 1 ? 'down' : 'up'}.`
      : !p.arrays.length ? 'The entry time frame is pulling back. Waiting for it to reach a PD array.'
        : level.broken ? `Waiting for a new leg to break ${side}.`
          : `The pullback reached a PD array. Waiting for a candle to close ${side}.`;
  result.factors = mandatoryConditions(
    bias,
    p?.against && p.arrays.length > 0,
    ltf.at(-1).close,
    level?.price,
  );
  return result;
}

// Chart-ready structure with candle times in place of indexes. Signals use the short legs in
// `s`; the chart and the written read also get the major structure, where a turn has to
// travel MAJOR_SWING ATR, so small pullbacks do not count as highs and lows.
const MAJOR_SWING = 2;
function summarize(s, c, rules) {
  const at = (i) => c[i].time;
  const major = structure(c, rules.legCandles, undefined, MAJOR_SWING);
  const high = new Set(major.highs), before = {};
  // Higher high / lower high, higher low / lower low, against the previous one of its kind.
  const swings = major.turns.map((p) => {
    const kind = high.has(p) ? 'H' : 'L', prev = before[kind];
    before[kind] = p.price;
    return { time: at(p.i), price: p.price, label: prev == null ? kind : `${p.price > prev ? 'H' : 'L'}${kind}` };
  });
  return {
    trend: s.trend,
    swingHigh: s.swingHigh,
    swingLow: s.swingLow,
    majorTrend: major.trend,
    // The major turning points, in time order, for the zigzag and labels on the chart.
    legs: swings.slice(-30),
    events: major.events.slice(-4).map((e) => ({ type: e.type, dir: e.dir, price: e.price, from: at(e.from), to: at(e.to) })),
    sweeps: s.sweeps.slice(-4).map((e) => ({ dir: e.dir, price: e.price, time: at(e.to) })),
    zones: [1, -1].flatMap((d) => Object.keys(ARRAY_NAMES).flatMap((k) =>
      s.zones.filter((z) => z.dir === d && z.kind === k).slice(-3)
        .map((z) => ({ kind: k, dir: d, top: z.top, bottom: z.bottom, time: at(z.i) })))),
  };
}
